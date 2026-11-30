#define _GNU_SOURCE

#include "dsp408-broker.h"
#include "dsp408-cache.h"
#include "dsp408-daemon.h"
#include "dsp408-startup.h"

#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

enum { LOAN_MS = 25000, RETRY_FIRST_MS = 250, RETRY_MAX_MS = 30000, LOCK_POLL_MS = 100 };
enum { SYNC_YIELD_MS = 3, SYNC_RESUME_MS = 250, SYNC_STALL_LIMIT = 3 };
enum { LIVE_SAMPLE_MS = 500, MAX_METER_TIMEOUTS = 3 };
enum { DSP_IDLE_NOTICE_MS = 10000 };
enum { LOAN_CAPTURE = 'C', LOAN_FULL_CAPTURE = 'A' };

struct dsp_broker {
    struct meter_connection meter;
    const struct sockaddr_in *address;
    const char *lock_path, *socket_path;
    struct dsp_cache cache;
    struct dsp_sync_progress sync;
    uint8_t handshake[HANDSHAKE_FRAME_COUNT][MAX_FRAME_SIZE];
    int loan, loan_priority;
    int64_t loan_until, retry_at, keepalive_at;
    unsigned retry_delay;
    unsigned stalled_passes, last_sync_progress;
    unsigned consecutive_meter_timeouts;
    bool refresh, startup;
};

bool dsp_broker_running(const char *socket_path)
{
    struct stat info;
    if (stat(socket_path, &info) < 0 || !S_ISSOCK(info.st_mode))
        return false;
    int owner = lock_with_suffix(socket_path, ".lock", O_CLOEXEC);
    if (owner < 0)
        return errno == EWOULDBLOCK;
    close(owner);
    return false;
}

int prepare_direct_link_session(const char *socket_path, struct sockaddr_in *destination)
{
    int64_t deadline;
    int control = begin_request(socket_path, 'L', &deadline);
    if (control < 0)
        return -1;
    int status = read_local_status(control, deadline);
    uint8_t endpoint[6];
    size_t received = 0;
    while (status == METER_OK && received < sizeof(endpoint)) {
        ssize_t size = read_local(control, (char *)endpoint + received, sizeof(endpoint) - received, deadline);
        if (size <= 0) {
            status = -1;
            if (size == 0)
                errno = EPROTO;
        } else {
            received += (size_t)size;
        }
    }
    if (status == METER_OK) {
        *destination = (struct sockaddr_in){ .sin_family = AF_INET };
        memcpy(&destination->sin_addr.s_addr, endpoint, 4);
        memcpy(&destination->sin_port, endpoint + 4, 2);
    } else if (status == METER_BUSY) {
        errno = EBUSY;
    } else if (status == METER_UNAVAILABLE) {
        errno = EOPNOTSUPP;
    } else if (status >= 0) {
        errno = EPROTO;
    }
    close_preserving_errno(control);
    return status == METER_OK ? 0 : -1;
}

int request_dsp_refresh(const char *socket_path)
{
    int64_t deadline;
    int fd = begin_request(socket_path, 'R', &deadline);
    if (fd < 0)
        return -1;
    int status = read_local_status(fd, deadline);
    if (status > METER_OK)
        errno = EIO;
    close_preserving_errno(fd);
    return status == METER_OK ? 0 : -1;
}

static int receive_loan(int control, struct dsp_loan *loan, int64_t deadline)
{
    int descriptors[2];
    union {
        struct cmsghdr align;
        unsigned char bytes[CMSG_SPACE(sizeof(descriptors))];
    } ancillary;
    struct iovec data = { .iov_base = loan->handshake, .iov_len = sizeof(loan->handshake) };
    struct msghdr message = {
        .msg_iov = &data, .msg_iovlen = 1,
        .msg_control = ancillary.bytes, .msg_controllen = sizeof(ancillary.bytes)
    };
    ssize_t count;
    do {
        if (wait_local(control, POLLIN, deadline) < 0)
            return -1;
        count = recvmsg(control, &message, MSG_CMSG_CLOEXEC);
    } while (count < 0 && (errno == EINTR || errno == EAGAIN));
    if (count < 0)
        return -1;

    size_t descriptor_count = 0;
    bool valid = count > 0 && !(message.msg_flags & (MSG_TRUNC | MSG_CTRUNC));
    for (struct cmsghdr *entry = CMSG_FIRSTHDR(&message); entry; entry = CMSG_NXTHDR(&message, entry)) {
        if (entry->cmsg_level != SOL_SOCKET || entry->cmsg_type != SCM_RIGHTS || entry->cmsg_len < CMSG_LEN(0)) {
            valid = false;
            continue;
        }
        size_t size = entry->cmsg_len - CMSG_LEN(0);
        for (size_t offset = 0; offset + sizeof(int) <= size; offset += sizeof(int)) {
            int received;
            memcpy(&received, CMSG_DATA(entry) + offset, sizeof(received));
            if (descriptor_count < sizeof(descriptors) / sizeof(descriptors[0]))
                descriptors[descriptor_count++] = received;
            else
                close(received);
        }
        if (size != sizeof(descriptors) || entry != CMSG_FIRSTHDR(&message))
            valid = false;
    }
    if (!valid || descriptor_count != sizeof(descriptors) / sizeof(descriptors[0])) {
        for (size_t index = 0; index < descriptor_count; index++)
            close(descriptors[index]);
        errno = EPROTO;
        return -1;
    }

    char *bytes = (char *)loan->handshake;
    size_t used = (size_t)count;
    while (used < sizeof(loan->handshake)) {
        count = read_local(control, bytes + used, sizeof(loan->handshake) - used, deadline);
        if (count <= 0) {
            if (count == 0)
                errno = EPROTO;
            close_preserving_errno(descriptors[0]);
            close_preserving_errno(descriptors[1]);
            return -1;
        }
        used += (size_t)count;
    }
    loan->fd = descriptors[0];
    loan->priority = descriptors[1];
    loan->control = control;
    return 0;
}

int borrow_dsp_session(const char *socket_path, struct dsp_loan *loan)
{
    *loan = (struct dsp_loan){ .control = -1, .fd = -1, .priority = -1 };
    int64_t deadline;
    int control = begin_request(socket_path, 'B', &deadline);
    if (control < 0)
        return -1;
    int status = read_local_status(control, deadline);
    if (status == METER_OK && receive_loan(control, loan, deadline) == 0)
        return 0;
    if (status == METER_BUSY)
        errno = EBUSY;
    else if (status == METER_UNAVAILABLE)
        errno = ENETDOWN;
    else if (status == BROKER_LEGACY)
        errno = EOPNOTSUPP;
    else if (status > METER_OK)
        errno = EPROTO;
    close_preserving_errno(control);
    return -1;
}

int finish_dsp_session(struct dsp_loan *loan, bool healthy, const struct dsp_capture *capture, bool complete)
{
    int fd = loan->control;
    if (fd < 0 || loan->fd < 0) {
        errno = EINVAL;
        return -1;
    }
    close(loan->fd);
    loan->fd = -1;
    loan->control = -1;
    bool has_capture = healthy && capture;
    char result = healthy ? 'O' : 'F';
    if (has_capture)
        result = complete ? LOAN_FULL_CAPTURE : LOAN_CAPTURE;
    int64_t now = monotonic_ms();
    int status = -1;
    if (now >= 0 && write_local(fd, &result, 1, now + CLIENT_MS) == 0 &&
        (!has_capture || write_local(fd, (const char *)capture, sizeof(*capture), now + CLIENT_MS) == 0))
        status = read_local_status(fd, now + CLIENT_MS);
    if (status > METER_OK)
        errno = EIO;
    close_preserving_errno(loan->priority);
    loan->priority = -1;
    close_preserving_errno(fd);
    return status == METER_OK ? 0 : -1;
}

static int send_loan(int control, struct dsp_broker *broker, int priority, int64_t deadline)
{
    int descriptors[] = {broker->meter.session.fd, priority};
    union {
        struct cmsghdr align;
        unsigned char bytes[CMSG_SPACE(sizeof(descriptors))];
    } ancillary = {0};
    struct iovec data = { .iov_base = broker->handshake, .iov_len = sizeof(broker->handshake) };
    struct msghdr message = {
        .msg_iov = &data, .msg_iovlen = 1,
        .msg_control = ancillary.bytes, .msg_controllen = sizeof(ancillary.bytes)
    };
    struct cmsghdr *entry = CMSG_FIRSTHDR(&message);
    entry->cmsg_level = SOL_SOCKET;
    entry->cmsg_type = SCM_RIGHTS;
    entry->cmsg_len = CMSG_LEN(sizeof(descriptors));
    memcpy(CMSG_DATA(entry), descriptors, sizeof(descriptors));

    ssize_t count;
    do {
        if (wait_local(control, POLLOUT, deadline) < 0)
            return -1;
        count = sendmsg(control, &message, MSG_NOSIGNAL);
    } while (count < 0 && (errno == EINTR || errno == EAGAIN));
    if (count <= 0)
        return -1;
    return write_local(control, (char *)broker->handshake + count, sizeof(broker->handshake) - (size_t)count, deadline);
}

static void reload_broker_cache(struct dsp_broker *broker)
{
    struct dsp_cache current;
    if (load_dsp_cache(broker->socket_path, &current) == 0)
        broker->cache = current;
}

static int publish_broker_cache(struct dsp_broker *broker, enum dsp_cache_state state)
{
    broker->cache.state = state;
    if (save_dsp_cache(broker->socket_path, &broker->cache) == 0)
        return 0;
    perror("DSP state");
    return -1;
}

static int broker_offline(struct dsp_broker *broker)
{
    // Shutdown revokes every copy of the loaned socket, even if the borrower is still running.
    if (broker->meter.session.fd >= 0)
        shutdown(broker->meter.session.fd, SHUT_RDWR);
    disconnect_meter(&broker->meter);
    broker->retry_at = monotonic_ms() + broker->retry_delay;
    broker->retry_delay = broker->retry_delay < RETRY_MAX_MS / 2 ? broker->retry_delay * 2 : RETRY_MAX_MS;
    reload_broker_cache(broker);
    return publish_broker_cache(broker, DSP_CACHE_OFFLINE);
}

static void begin_synchronization(struct dsp_broker *broker)
{
    broker->sync = (struct dsp_sync_progress){0};
    broker->stalled_passes = 0;
    broker->last_sync_progress = 0;
    broker->refresh = true;
}

static int connect_broker(struct dsp_broker *broker)
{
    struct session *session = &broker->meter.session;
    memset(broker->handshake, 0, sizeof(broker->handshake));
    if (connect_session_with_timeout(session, broker->address, HANDSHAKE_MS) != 0)
        return -1;
    int ready = await_dsp_session_ready(session);
    if (ready < 0)
        return -1;
    if (ready)
        fputs("DSP session-ready marker received (0xBE).\n", stderr);

    const int enabled = 1, idle = 5, interval = 2, count = 3;
    if (setsockopt(session->fd, SOL_SOCKET, SO_KEEPALIVE, &enabled, sizeof(enabled)) < 0 ||
        setsockopt(session->fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle)) < 0 ||
        setsockopt(session->fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof(interval)) < 0 ||
        setsockopt(session->fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof(count)) < 0) {
        perror("DSP keepalive");
        return -1;
    }
    broker->startup = true;
    begin_synchronization(broker);
    return 0;
}

static int publish_synchronized_configuration(struct dsp_broker *broker)
{
    struct dsp_cache current = { .state = DSP_CACHE_READY, .presets = broker->sync.presets };
    if (!dsp_configuration_valid(broker->sync.config)) {
        fputs("DSP synchronization: invalid channel settings.\n", stderr);
        return -1;
    }
    memcpy(current.config, broker->sync.config, sizeof(current.config));
    current.recorded_at_ms = dsp_wall_time_ms();
    if (current.recorded_at_ms <= 0) {
        perror("DSP timer");
        return -1;
    }
    if (current.recorded_at_ms <= broker->cache.recorded_at_ms) {
        if (broker->cache.recorded_at_ms == INT64_MAX) {
            errno = EOVERFLOW;
            perror("DSP state time");
            return -1;
        }
        current.recorded_at_ms = broker->cache.recorded_at_ms + 1;
    }
    if (save_dsp_cache(broker->socket_path, &current) != 0 ||
        set_dsp_refresh_pending(broker->socket_path, false) != 0) {
        perror("DSP state");
        return -1;
    }
    broker->cache = current;
    broker->meter.length = 0;
    broker->consecutive_meter_timeouts = 0;
    broker->startup = false;
    broker->refresh = false;
    broker->retry_at = 0;
    broker->retry_delay = RETRY_FIRST_MS;
    broker->keepalive_at = monotonic_ms() + DSP_IDLE_NOTICE_MS;
    return 0;
}

static void continue_synchronization(struct dsp_broker *broker)
{
    enum dsp_sync_result result = advance_fir408_sync(&broker->meter.session, &broker->sync,
                                                      broker->handshake, broker->startup);
    switch (result) {
        case DSP_SYNC_DONE:
            if (publish_synchronized_configuration(broker) < 0)
                broker_offline(broker);
            return;
        case DSP_SYNC_MORE:
        case DSP_SYNC_PENDING:
            if (broker->sync.next == broker->last_sync_progress)
                broker->stalled_passes++;
            else
                broker->stalled_passes = 0;
            broker->last_sync_progress = broker->sync.next;
            if (broker->stalled_passes < SYNC_STALL_LIMIT) {
                unsigned delay = result == DSP_SYNC_MORE ? SYNC_YIELD_MS : SYNC_RESUME_MS;
                broker->retry_at = monotonic_ms() + delay;
                return;
            }
            fputs("DSP synchronization: repeated passes without progress.\n", stderr);
            break;
        case DSP_SYNC_FAILED:
            break;
    }
    broker_offline(broker);
}

static void synchronize_broker(struct dsp_broker *broker, int64_t now)
{
    int priority = lock_meter_priority(broker->lock_path);
    if (priority < 0) {
        if (lock_failure() == METER_BUSY)
            broker->retry_at = now + LOCK_POLL_MS;
        else
            broker_offline(broker);
        return;
    }

    struct meter_connection *meter = &broker->meter;
    if (meter->lock < 0) {
        meter->lock = lock_file(broker->lock_path, O_CLOEXEC);
        if (meter->lock < 0) {
            if (lock_failure() == METER_BUSY)
                broker->retry_at = now + LOCK_POLL_MS;
            else
                broker_offline(broker);
            close(priority);
            return;
        }
    }

    if (broker->cache.state != DSP_CACHE_SYNCING)
        reload_broker_cache(broker);
    if ((broker->cache.state != DSP_CACHE_SYNCING && publish_broker_cache(broker, DSP_CACHE_SYNCING) < 0) ||
        (meter->session.fd < 0 && connect_broker(broker) < 0)) {
        broker_offline(broker);
    } else {
        continue_synchronization(broker);
    }
    close(priority);
}

static bool broker_is_ready(const struct dsp_broker *broker)
{
    return broker->meter.session.fd >= 0 && broker->cache.state == DSP_CACHE_READY && !broker->refresh;
}

static void maintain_idle_session(struct dsp_broker *broker, int64_t now)
{
    int priority = lock_meter_priority(broker->lock_path);
    if (priority < 0) {
        if (lock_failure() == METER_BUSY)
            broker->keepalive_at = now + LOCK_POLL_MS;
        else
            broker_offline(broker);
        return;
    }

    struct session *session = &broker->meter.session;
    broker->meter.length = 0;
    session->deadline = now + LIVE_SAMPLE_MS;
    const char *error = discard_pending_responses(session);
    if (error == NULL)
        error = confirm_dsp_session(session, false);
    if (error != NULL) {
        fprintf(stderr, "DSP idle session notice: %s\n", error);
        // An overdue notice ACK must not be mistaken for acknowledgment of a write.
        broker_offline(broker);
    } else {
        broker->keepalive_at = monotonic_ms() + DSP_IDLE_NOTICE_MS;
    }
    close(priority);
}

static char broker_measure(struct dsp_broker *broker)
{
    if (broker->loan >= 0)
        return METER_BUSY;
    if (!broker_is_ready(broker))
        return METER_UNAVAILABLE;
    int priority = lock_meter_priority(broker->lock_path);
    if (priority < 0)
        return (char)lock_failure();
    int64_t now = monotonic_ms();
    uint8_t enabled_limiters = fir408_enabled_limiters(broker->cache.config);
    enum meter_sample sample = now < 0 ? METER_SAMPLE_FAILED
                                       : sample_meter(&broker->meter, supported_firmware, now + LIVE_SAMPLE_MS,
                                                      enabled_limiters);
    if (sample == METER_SAMPLE_OK) {
        broker->consecutive_meter_timeouts = 0;
        broker->keepalive_at = broker->meter.sampled_at + DSP_IDLE_NOTICE_MS;
    }
    bool stalled = sample == METER_SAMPLE_MISSING && ++broker->consecutive_meter_timeouts == MAX_METER_TIMEOUTS;
    if (stalled)
        fputs("DSP meters: three consecutive sample timeouts.\n", stderr);
    if (stalled || sample == METER_SAMPLE_FAILED)
        broker_offline(broker);
    close(priority);
    return sample == METER_SAMPLE_OK ? METER_OK : METER_UNAVAILABLE;
}

static void release_loan_priority(int priority)
{
    // The borrower's duplicate keeps the lock across a broker crash. Unlock all copies on normal release.
    if (flock(priority, LOCK_UN) < 0)
        perror("DSP loan priority");
    close(priority);
}

static bool grant_broker_loan(int client, struct dsp_broker *broker, int64_t deadline)
{
    char status = METER_UNAVAILABLE;
    int priority = -1;
    if (broker->loan >= 0) {
        status = METER_BUSY;
    } else if (broker_is_ready(broker)) {
        priority = lock_meter_priority(broker->lock_path);
        if (priority < 0)
            status = (char)lock_failure();
        else if (connection_alive(broker->meter.session.fd, POLLRDHUP))
            status = METER_OK;
        else
            broker_offline(broker);
    }
    if (write_local(client, &status, 1, deadline) < 0 || status != METER_OK) {
        if (priority >= 0)
            close(priority);
        return false;
    }
    if (send_loan(client, broker, priority, deadline) < 0) {
        broker_offline(broker);
        release_loan_priority(priority);
        return false;
    }
    broker->meter.length = 0;
    broker->loan = client;
    broker->loan_priority = priority;
    broker->loan_until = monotonic_ms() + LOAN_MS;
    return true;
}

static int publish_loan_settings(struct dsp_broker *broker, const struct dsp_capture *capture, bool complete)
{
    struct dsp_cache cache = broker->cache;
    if ((!capture->blocks && !capture->presets.slots) || (complete && capture->blocks != UINT32_MAX) ||
        cache.state != DSP_CACHE_READY)
        return -1;
    if (capture->blocks == 1 && capture->presets.slots == PRESET_ALL_SLOTS) {
        // A directory read verifies block zero only. A different preset needs a full configuration read.
        if ((cache.presets.active_plus_one && capture->presets.active_plus_one != cache.presets.active_plus_one) ||
            memcmp(cache.config + ACTIVE_PRESET_NAME_OFFSET, capture->config + ACTIVE_PRESET_NAME_OFFSET,
                   PRESET_NAME_SIZE) != 0)
            return -1;
    }
    for (unsigned block = 0; block < FIR_BLOCK_COUNT; block++) {
        if (capture->blocks & (UINT32_C(1) << block)) {
            unsigned size = block == FIR_BLOCK_COUNT - 1 ? FIR_LAST_BLOCK_SIZE : BLOCK_DATA_SIZE;
            unsigned offset = block * BLOCK_DATA_SIZE;
            memcpy(cache.config + offset, capture->config + offset, size);
        }
    }
    bool directory_changed = false;
    for (unsigned index = 0; index < PRESET_COUNT; index++) {
        uint32_t bit = UINT32_C(1) << index;
        if (capture->presets.slots & bit) {
            if (!(cache.presets.slots & bit) ||
                memcmp(cache.presets.names[index], capture->presets.names[index], PRESET_NAME_SIZE) != 0)
                directory_changed = true;
            memcpy(cache.presets.names[index], capture->presets.names[index], PRESET_NAME_SIZE);
        }
    }
    cache.presets.slots |= capture->presets.slots;
    if (capture->presets.active_plus_one)
        cache.presets.active_plus_one = capture->presets.active_plus_one;
    if (capture->presets.availability_known) {
        if (!cache.presets.availability_known || cache.presets.occupied != capture->presets.occupied)
            directory_changed = true;
        cache.presets.availability_known = true;
        cache.presets.occupied = capture->presets.occupied;
    }
    if (capture->blocks || directory_changed) {
        if (!dsp_configuration_valid(cache.config))
            return -1;
        int64_t time = dsp_wall_time_ms();
        if (time <= 0 || cache.recorded_at_ms == INT64_MAX)
            return -1;
        cache.recorded_at_ms = time > cache.recorded_at_ms ? time : cache.recorded_at_ms + 1;
    }
    if (save_dsp_cache(broker->socket_path, &cache) != 0)
        return -1;
    broker->cache = cache;
    return 0;
}

static int receive_loan_settings(struct dsp_broker *broker, bool complete)
{
    int64_t now = monotonic_ms();
    if (now < 0)
        return -1;
    int64_t deadline = now + phase_timeout(now, broker->loan_until, LOCAL_IO_MS);
    struct dsp_capture capture;
    size_t used = 0;
    while (used < sizeof(capture)) {
        ssize_t count = read_local(broker->loan, (char *)&capture + used, sizeof(capture) - used, deadline);
        if (count <= 0)
            return -1;
        used += (size_t)count;
    }
    now = monotonic_ms();
    if (now < 0 || now >= deadline)
        return -1;
    return publish_loan_settings(broker, &capture, complete);
}

static void release_broker_loan(struct dsp_broker *broker, int completion)
{
    char status = METER_OK;
    bool has_capture = completion == LOAN_CAPTURE || completion == LOAN_FULL_CAPTURE;
    if (has_capture && receive_loan_settings(broker, completion == LOAN_FULL_CAPTURE) != 0)
        status = METER_UNAVAILABLE;
    bool healthy = (completion == 'O' || has_capture) && connection_alive(broker->meter.session.fd, POLLRDHUP);
    if ((!healthy || status != METER_OK) && broker_offline(broker) < 0)
        status = METER_UNAVAILABLE;

    int64_t now = monotonic_ms();
    if (now >= 0 && (completion == 'O' || completion == 'F' || has_capture))
        write_local(broker->loan, &status, 1, now + LOCAL_IO_MS);
    close(broker->loan);
    release_loan_priority(broker->loan_priority);
    broker->loan = -1;
    broker->loan_priority = -1;
}

static size_t format_broker_status(struct dsp_broker *broker, char *buffer, size_t capacity)
{
    FILE *output = fmemopen(buffer, capacity, "w");
    if (!output)
        return 0;
    // The broker retains the verified meter frame for as long as the JSON sample is reusable.
    int result = write_metered_status_json(output, &broker->cache, broker->meter.session.response + 2);
    long length = ftell(output);
    int closed = fclose(output);
    return result == 0 && closed == 0 && length > 0 && (size_t)length < capacity ? (size_t)length : 0;
}

void send_direct_link_endpoint(int client, const struct sockaddr_in *destination, int64_t deadline)
{
    uint8_t reply[7] = {METER_OK};
    memcpy(reply + 1, &destination->sin_addr.s_addr, 4);
    memcpy(reply + 5, &destination->sin_port, 2);
    write_local(client, (const char *)reply, sizeof(reply), deadline);
}

static void grant_direct_link_session(int client, struct dsp_broker *broker, int64_t deadline)
{
    // The caller holds the priority lock throughout the fresh, checked LAN session.
    char status = METER_OK;
    int priority = lock_meter_priority(broker->lock_path);
    if (priority >= 0) {
        close(priority);
        status = METER_BUSY;
    } else if (errno != EWOULDBLOCK || broker->loan >= 0) {
        status = METER_BUSY;
    } else if (broker->meter.session.fd >= 0 && (!broker->startup || broker->sync.next >= 2)) {
        // A synchronized or identified V0113P stays on its existing cache/loan path.
        status = METER_UNAVAILABLE;
    } else if (broker->meter.lock >= 0 && broker_offline(broker) < 0) {
        status = METER_BUSY;
    }

    if (status == METER_OK)
        send_direct_link_endpoint(client, broker->address, deadline);
    else
        write_local(client, &status, 1, deadline);
}

static bool serve_broker_client(int client, struct dsp_broker *broker)
{
    int64_t now = monotonic_ms();
    if (now < 0)
        return false;
    char command;
    if (read_local(client, &command, 1, now + LOCAL_IO_MS) != 1 || !connection_alive(client, 0))
        return false;
    now = monotonic_ms();
    if (now < 0)
        return false;
    if (command == 'R') {
        char status = METER_OK;
        if (!broker->refresh) {
            // A borrower can still publish its verified write while the refresh waits.
            if (set_dsp_refresh_pending(broker->socket_path, true) == 0)
                begin_synchronization(broker);
            else
                status = METER_UNAVAILABLE;
        }
        write_local(client, &status, 1, now + LOCAL_IO_MS);
        return false;
    }
    if (command == 'B')
        return grant_broker_loan(client, broker, now + LOCAL_IO_MS);
    if (command == 'L') {
        grant_direct_link_session(client, broker, now + LOCAL_IO_MS);
        return false;
    }

    char status = command == 'M' || command == 'S' ? broker_measure(broker) : METER_UNAVAILABLE;
    char combined[4096];
    const char *response = broker->meter.json;
    size_t length = broker->meter.length;
    if (status == METER_OK && command == 'S') {
        response = combined;
        length = format_broker_status(broker, combined, sizeof(combined));
        if (!length)
            status = METER_UNAVAILABLE;
    }
    now = monotonic_ms();
    if (now >= 0 && write_local(client, &status, 1, now + LOCAL_IO_MS) == 0 && status == METER_OK)
        write_local(client, response, length, now + LOCAL_IO_MS);
    return false;
}

static int listen_for_broker_clients(int listener, struct dsp_broker *broker)
{
    while (!daemon_stopping()) {
        int64_t now = monotonic_ms();
        if (now < 0)
            break;
        if (broker->loan >= 0 && now >= broker->loan_until)
            release_broker_loan(broker, -1);

        bool needs_sync = broker->meter.session.fd < 0 || broker->refresh;
        if (broker->loan < 0 && needs_sync && now >= broker->retry_at) {
            synchronize_broker(broker, now);
            continue;
        }
        bool idle_session = broker->loan < 0 && broker_is_ready(broker);

        struct pollfd watch[] = {
            { .fd = listener, .events = POLLIN },
            { .fd = broker->loan, .events = POLLIN },
            { .fd = broker->loan < 0 ? broker->meter.session.fd : -1, .events = POLLRDHUP }
        };
        int timeout = LOCAL_IO_MS;
        if (broker->loan >= 0)
            timeout = (int)phase_timeout(now, broker->loan_until, LOCAL_IO_MS);
        else if (needs_sync)
            timeout = (int)phase_timeout(now, broker->retry_at, LOCAL_IO_MS);
        else if (idle_session)
            timeout = (int)phase_timeout(now, broker->keepalive_at, LOCAL_IO_MS);

        int ready = poll(watch, sizeof(watch) / sizeof(watch[0]), timeout);
        if (ready < 0 && errno != EINTR)
            break;
        if (ready == 0 && idle_session && !daemon_stopping()) {
            now = monotonic_ms();
            if (now >= broker->keepalive_at)
                maintain_idle_session(broker, now);
        }
        if (ready <= 0 || daemon_stopping())
            continue;
        if (watch[1].revents) {
            char completion;
            ssize_t size = read_local(broker->loan, &completion, 1, broker->loan_until);
            int64_t received = monotonic_ms();
            if (size != 1 || received < 0 || received >= broker->loan_until)
                release_broker_loan(broker, -1);
            else if (completion == LOAN_METER_REPLY)
                broker->meter.session.pending_meter_length = 0;
            else
                release_broker_loan(broker, completion);
        }
        if (watch[2].revents)
            broker_offline(broker);
        if (watch[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
            errno = EIO;
            break;
        }
        if (!(watch[0].revents & POLLIN))
            continue;

        int client = accept4(listener, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (client < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == ECONNABORTED)
                continue;
            break;
        }
        if (!serve_broker_client(client, broker))
            close(client);
    }
    if (broker->loan >= 0) {
        release_broker_loan(broker, -1);
    } else {
        if (daemon_stopping() && broker->meter.session.fd >= 0 && broker->cache.state == DSP_CACHE_READY) {
            send_dsp_session_end(&broker->meter.session);
            disconnect_meter(&broker->meter);
        }
        broker_offline(broker);
    }
    return daemon_stopping() ? 0 : 1;
}

int run_dsp_broker(int listener, const struct sockaddr_un *local, const struct sockaddr_in *address,
                   const char *lock_path)
{
    struct dsp_broker broker = {
        .meter = { .session.fd = -1, .lock = -1 }, .loan = -1, .loan_priority = -1,
        .address = address, .lock_path = lock_path, .socket_path = local->sun_path,
        .retry_delay = RETRY_FIRST_MS
    };
    reload_broker_cache(&broker);
    if (publish_broker_cache(&broker, DSP_CACHE_SYNCING) < 0)
        return 1;
    if (bind_local_listener(listener, local) < 0) {
        perror("DSP meter service");
        publish_broker_cache(&broker, DSP_CACHE_OFFLINE);
        return 1;
    }

    int status = listen_for_broker_clients(listener, &broker);
    if (status != 0)
        perror("DSP meter service");
    unlink(broker.socket_path);
    return status;
}
