#define _GNU_SOURCE

#include "dsp408-broker.h"
#include "dsp408-daemon.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

enum { IDLE_MS = 4000, MEASUREMENT_MS = 3200, SAMPLE_INTERVAL_MS = 250 };

struct meter_target {
    struct sockaddr_in address;
    const char *usb_device;
};

int pause_meter_service(const char *socket_path)
{
    int64_t deadline;
    int fd = begin_request(socket_path, 'P', &deadline);
    if (fd < 0)
        return errno == ENOENT || errno == ECONNREFUSED ? 0 : -1;
    int status = read_local_status(fd, deadline);
    if (status > METER_OK)
        errno = EPROTO;
    close_preserving_errno(fd);
    return status == METER_OK ? 0 : -1;
}

static enum meter_result read_sample_service(const char *socket_path, char command, char *buffer,
                                             size_t capacity, size_t *length)
{
    *length = 0;
    int64_t deadline;
    int fd = begin_request(socket_path, command, &deadline);
    if (fd < 0)
        return METER_UNAVAILABLE;

    int status = read_local_status(fd, deadline);
    if (status == METER_OK) {
        size_t used = 0;
        while (used < capacity) {
            ssize_t count = read_local(fd, buffer + used, capacity - used, deadline);
            if (count < 0)
                break;
            if (count == 0) {
                if (used != 0) {
                    buffer[used] = '\0';
                    *length = used;
                    close(fd);
                    return METER_OK;
                }
                errno = EPROTO;
                break;
            }
            used += (size_t)count;
        }
        if (used == capacity)
            errno = EMSGSIZE;
    } else if (status >= 0) {
        switch (status) {
            case METER_BUSY: errno = EBUSY; break;
            case METER_UNAVAILABLE: errno = EIO; break;
            case BROKER_LEGACY: errno = EOPNOTSUPP; break;
            default: errno = EPROTO; break;
        }
    }
    close_preserving_errno(fd);
    return status == METER_BUSY ? METER_BUSY : METER_UNAVAILABLE;
}

enum meter_result read_meter_service(const char *socket_path, char *buffer, size_t capacity, size_t *length)
{
    return read_sample_service(socket_path, 'M', buffer, capacity, length);
}

enum meter_result read_status_service(const char *socket_path, char *buffer, size_t capacity, size_t *length)
{
    return read_sample_service(socket_path, 'S', buffer, capacity, length);
}

static void close_meter_session(struct meter_connection *meter)
{
    if (meter->session.fd >= 0)
        close(meter->session.fd);
    if (meter->lock >= 0)
        close(meter->lock);
    meter->session.fd = -1;
    meter->firmware = NULL;
    meter->lock = -1;
}

void disconnect_meter(struct meter_connection *meter)
{
    close_meter_session(meter);
    meter->length = 0;
}

enum meter_sample sample_meter(struct meter_connection *meter, const char *firmware, int64_t deadline,
                               uint8_t enabled_limiters)
{
    int64_t now = monotonic_ms();
    unsigned timeout = phase_timeout(now, deadline, SAMPLE_MS);
    if (timeout == 0)
        return METER_SAMPLE_FAILED;
    if (meter->length != 0 && now - meter->sampled_at < SAMPLE_INTERVAL_MS)
        return METER_SAMPLE_OK;

    meter->length = 0;
    FILE *output = fmemopen(meter->json, sizeof(meter->json), "w");
    if (!output)
        return METER_SAMPLE_FAILED;
    meter->session.deadline = now + timeout;
    errno = 0;
    bool dynamics_complete;
    int error = write_meters_json(&meter->session, firmware, output, enabled_limiters, &dynamics_complete);
    bool missing = error && errno == ETIMEDOUT && meter->session.response_received == 0;
    long size = ftell(output);
    if (fclose(output) == EOF)
        return METER_SAMPLE_FAILED;
    if (missing)
        return METER_SAMPLE_MISSING;
    if (error || size <= 0 || (size_t)size >= sizeof(meter->json))
        return METER_SAMPLE_FAILED;
    meter->length = (size_t)size;
    meter->sampled_at = now;
    return dynamics_complete ? METER_SAMPLE_OK : METER_SAMPLE_PARTIAL;
}

static int connect_meter(struct session *session, const struct meter_target *target, unsigned timeout)
{
#ifdef DSP408_ENABLE_USB
    if (target->usb_device)
        return connect_usb_session(session, target->usb_device, false) != 0 ||
               reset_deadline_with_timeout(session, timeout) != 0;
#endif
    return connect_session_with_timeout(session, &target->address, timeout);
}

static enum meter_result measure_once(struct meter_connection *meter, const struct meter_target *target,
                                      const char *lock_path, int64_t deadline, bool *can_retry)
{
    *can_retry = false;
    int priority = lock_meter_priority(lock_path);
    if (priority < 0)
        return lock_failure();
    close(priority);

    int64_t now = monotonic_ms();
    if (now < 0 || now >= deadline)
        goto unavailable;
    if (meter->session.fd >= 0 && now >= meter->idle_deadline)
        disconnect_meter(meter);
    if (meter->session.fd < 0) {
        meter->length = 0;
        meter->lock = lock_file(lock_path, O_CLOEXEC);
        if (meter->lock < 0)
            return lock_failure();
        char name[UINT8_MAX] = { 0 };
        unsigned timeout = phase_timeout(monotonic_ms(), deadline, HANDSHAKE_MS);
        if (timeout == 0)
            goto unavailable;
        if (connect_meter(&meter->session, target, timeout) != 0 ||
            read_handshake(&meter->session, name, NULL) != 0)
            goto retry_connection;
        const char *classic = classic_meter_firmware_for(name);
        const char *mini = target->usb_device ? mini_firmware_for(name) : NULL;
        if (strcmp(name, supported_firmware) == 0)
            meter->firmware = supported_firmware;
        else if (strcmp(name, fir408_v0115p_firmware) == 0)
            meter->firmware = fir408_v0115p_firmware;
        else if (classic && strcmp(name, classic) == 0)
            meter->firmware = classic;
        else if (mini)
            meter->firmware = mini;
        else {
            fprintf(stderr, "DSP meters: Firmware %s has no supported meter profile.\n", name);
            goto unavailable;
        }
    } else if (!connection_alive(meter->session.fd, POLLRDHUP)) {
        goto retry_connection;
    }

    enum meter_sample sample = sample_meter(meter, meter->firmware, deadline, UINT8_MAX);
    if (sample == METER_SAMPLE_PARTIAL) {
        // Publish the levels and retire the session so a late block cannot be reused.
        close_meter_session(meter);
        return METER_OK;
    }
    if (sample != METER_SAMPLE_OK)
        goto retry_connection;
    now = monotonic_ms();
    if (now < 0)
        goto unavailable;
    meter->idle_deadline = now + IDLE_MS;
    return METER_OK;

retry_connection:
    *can_retry = true;
unavailable:
    disconnect_meter(meter);
    return METER_UNAVAILABLE;
}

static enum meter_result measure(struct meter_connection *meter, const struct meter_target *target,
                                 const char *lock_path)
{
    int64_t now = monotonic_ms();
    if (now < 0)
        return METER_UNAVAILABLE;

    // Keep a reconnect within a single measurement deadline and check manual priority again.
    int64_t deadline = now + MEASUREMENT_MS;
    bool can_retry;
    enum meter_result result = measure_once(meter, target, lock_path, deadline, &can_retry);
    if (can_retry && !daemon_stopping())
        result = measure_once(meter, target, lock_path, deadline, &can_retry);
    return result;
}

static void serve_client(int fd, struct meter_connection *meter, const struct meter_target *target,
                         const char *lock_path)
{
    int64_t now = monotonic_ms();
    if (now < 0)
        return;
    char command;
    if (read_local(fd, &command, 1, now + LOCAL_IO_MS) != 1 || !connection_alive(fd, 0))
        return;
    char status = METER_UNAVAILABLE;
    if (command == 'P') {
        disconnect_meter(meter);
        status = METER_OK;
    } else if (command == 'L' && !target->usb_device) {
        int priority = lock_meter_priority(lock_path);
        if (priority >= 0) {
            close(priority);
            status = METER_BUSY;
        } else if (errno == EWOULDBLOCK) {
            disconnect_meter(meter);
            now = monotonic_ms();
            if (now >= 0)
                send_direct_link_endpoint(fd, &target->address, now + LOCAL_IO_MS);
            return;
        }
    } else if (command == 'M') {
        status = (char)measure(meter, target, lock_path);
    } else if (command == 'B' || command == 'S') {
        status = BROKER_LEGACY;
    }
    now = monotonic_ms();
    if (now >= 0 && write_local(fd, &status, 1, now + LOCAL_IO_MS) == 0 &&
        command == 'M' && status == METER_OK)
        write_local(fd, meter->json, meter->length, now + LOCAL_IO_MS);
}

static int listen_for_clients(int listener, const struct meter_target *target, const char *lock_path)
{
    struct meter_connection meter = { .session.fd = -1, .lock = -1 };
    struct pollfd watcher = { .fd = listener, .events = POLLIN };
    while (!daemon_stopping()) {
        int64_t now = monotonic_ms();
        if (now < 0)
            break;
        if (meter.session.fd >= 0 && now >= meter.idle_deadline)
            disconnect_meter(&meter);
        int64_t until_idle = meter.session.fd >= 0 ? meter.idle_deadline - now : IDLE_MS;
        int timeout = until_idle < LOCAL_IO_MS ? (int)until_idle : LOCAL_IO_MS;
        int ready = poll(&watcher, 1, timeout);
        if (ready < 0 && errno != EINTR)
            break;
        if (ready <= 0 || daemon_stopping())
            continue;
        int client = accept4(listener, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (client < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == ECONNABORTED)
                continue;
            break;
        }
        serve_client(client, &meter, target, lock_path);
        close(client);
    }
    disconnect_meter(&meter);
    return daemon_stopping() ? 0 : 1;
}

int run_meter_daemon(const char *address, const char *port, const char *lock_path, const char *socket_path,
                     bool synchronize, const char *usb_device)
{
    unsigned numeric_port;
    struct meter_target target = { .address.sin_family = AF_INET, .usb_device = usb_device };
    struct sockaddr_un local;
    if (unix_address(&local, socket_path) < 0 || *lock_path == '\0' ||
        (!target.usb_device && (inet_pton(AF_INET, address, &target.address.sin_addr) != 1 ||
         !parse_integer(port, "DSP port", 1, UINT16_MAX, &numeric_port)))) {
        fputs("Invalid DSP meter service configuration.\n", stderr);
        return 2;
    }
    if (!target.usb_device)
        target.address.sin_port = htons((uint16_t)numeric_port);

    if (install_daemon_signals() < 0) {
        perror("DSP meter service");
        return 1;
    }
    int owner = lock_with_suffix(socket_path, ".lock", O_CLOEXEC);
    if (owner < 0) {
        perror("DSP meter service");
        return 1;
    }

    int status = 1;
    int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (listener < 0 || remove_stale_socket(&local) < 0) {
        perror("DSP meter service");
    } else if (synchronize && !target.usb_device) {
        status = run_dsp_broker(listener, &local, &target.address, lock_path);
    } else if (bind_local_listener(listener, &local) < 0) {
        perror("DSP meter service");
    } else {
        status = listen_for_clients(listener, &target, lock_path);
        if (status != 0)
            perror("DSP meter service");
        unlink(socket_path);
    }

    if (listener >= 0)
        close(listener);
    close(owner);
    return status;
}
