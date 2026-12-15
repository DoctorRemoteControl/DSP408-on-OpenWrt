#define _POSIX_C_SOURCE 200809L

#include "dsp408-broker.h"
#include "dsp408-daemon.h"

#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#ifdef DSP408_ENABLE_USB
#include <linux/hidraw.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#endif

enum { FIR_METER_PAYLOAD_SIZE = 43, V0104_METER_PAYLOAD_SIZE = 39, MINI_METER_PAYLOAD_SIZE = 28 };

static const struct {
    uint8_t command;
    const char *field;
} handshake[] = {
    [HANDSHAKE_INIT_FRAME] = { HANDSHAKE, "init" },
    [HANDSHAKE_DEVICE_FRAME] = { DEVICE_INFO, "device" },
    [HANDSHAKE_SYSTEM_FRAME] = { SYSTEM_INFO, "system" },
};
_Static_assert(sizeof(handshake) / sizeof(handshake[0]) == HANDSHAKE_FRAME_COUNT,
               "Handshake frame count must match the storage used for dumps");

int reset_deadline_with_timeout(struct session *session, unsigned timeout_ms)
{
    int64_t now = monotonic_ms();
    if (now < 0) {
        perror("DSP timer");
        return 1;
    }
    session->deadline = now + timeout_ms;
    return 0;
}

int reset_deadline(struct session *session)
{
    return reset_deadline_with_timeout(session, TIMEOUT_MS);
}

static int wait_for(int fd, short events, int64_t deadline, bool retry_interrupted)
{
    struct pollfd request = { .fd = fd, .events = events };
    for (;;) {
        int64_t now = monotonic_ms();
        if (now < 0)
            return -1;
        if (now >= deadline) {
            errno = ETIMEDOUT;
            return -1;
        }
        int timeout = (int)(deadline - now);
        if (!retry_interrupted) {
            // SIGTERM may arrive between the USB request and the first poll.
            if (daemon_stopping()) {
                errno = EINTR;
                return -1;
            }
            if (timeout > 100)
                timeout = 100;
        }
        int ready = poll(&request, 1, timeout);
        if (ready > 0)
            return 0;
        if (ready < 0 && (errno != EINTR || !retry_interrupted))
            return -1;
    }
}

static int connect_until(int fd, const struct sockaddr_in *address, int64_t deadline)
{
    if (connect(fd, (const struct sockaddr *)address, sizeof(*address)) == 0)
        return 0;
    if (errno != EINPROGRESS || wait_for(fd, POLLOUT, deadline, true) < 0)
        return -1;

    int error;
    socklen_t length = sizeof(error);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) < 0)
        return -1;
    if (error != 0) {
        errno = error;
        return -1;
    }
    return 0;
}

int connect_session_with_timeout(struct session *session, const struct sockaddr_in *address, unsigned timeout_ms)
{
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("Socket");
        return 1;
    }

    int64_t start = monotonic_ms();
    if (start < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
        connect_until(fd, address, start + timeout_ms) < 0) {
        perror("DSP connection");
        close(fd);
        return 1;
    }

    *session = (struct session){ .fd = fd, .deadline = start + timeout_ms };
    return 0;
}

int connect_session(struct session *session, const struct sockaddr_in *address)
{
    return connect_session_with_timeout(session, address, TIMEOUT_MS);
}

#ifdef DSP408_ENABLE_USB
enum { HID_USB_BUS = 3, DSP_USB_VENDOR = 0x0168, DSP_USB_PRODUCT = 0x0821, USB_REPORT_SIZE = 64 };

static bool hidraw_device_path(const char *device)
{
    static const char prefix[] = "/dev/hidraw";
    size_t prefix_length = sizeof(prefix) - 1;
    if (strncmp(device, prefix, prefix_length) != 0)
        return false;
    const char *number = device + prefix_length;
    return *number != '\0' && number[strspn(number, "0123456789")] == '\0';
}

bool usb_device_path(const char *device)
{
    static const char prefix[] = "/dev/dsp408/";
    if (hidraw_device_path(device))
        return true;
    if (strncmp(device, prefix, sizeof(prefix) - 1) != 0)
        return false;
    const char *id = device + sizeof(prefix) - 1;
    static const char initial[] = "abcdefghijklmnopqrstuvwxyz0123456789";
    static const char allowed[] = "abcdefghijklmnopqrstuvwxyz0123456789-";
    size_t length = strlen(id);
    return length > 0 && length <= 24 && strchr(initial, id[0]) && strspn(id, allowed) == length;
}

int connect_usb_session(struct session *session, const char *device, bool exclusive)
{
    if (!usb_device_path(device)) {
        fputs("USB device must be a /dev/hidrawN path or a stable alias under /dev/dsp408/.\n", stderr);
        return 2;
    }

    char alias_target[sizeof("/dev/hidraw") + 20];
    const char *node = device;
    if (!hidraw_device_path(device)) {
        ssize_t length = readlink(device, alias_target, sizeof(alias_target) - 1);
        if (length < 0) {
            perror(device);
            return 1;
        }
        alias_target[length] = '\0';
        if ((size_t)length >= sizeof(alias_target) - 1 || !hidraw_device_path(alias_target)) {
            fprintf(stderr, "%s: USB alias must point to an absolute /dev/hidrawN path.\n", device);
            return 1;
        }
        node = alias_target;
    }

    int fd = open(node, O_RDWR | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) {
        perror(device);
        return 1;
    }
    // A configured alias reserves its physical node even if a second alias points to it.
    if (flock(fd, (exclusive || node != device ? LOCK_EX : LOCK_SH) | LOCK_NB) < 0) {
        fprintf(stderr, "%s: could not lock USB device (%s).\n", device, strerror(errno));
        close(fd);
        return 1;
    }

    struct hidraw_devinfo info = {0};
    if (ioctl(fd, HIDIOCGRAWINFO, &info) < 0 || info.bustype != HID_USB_BUS ||
        info.vendor != DSP_USB_VENDOR || info.product != DSP_USB_PRODUCT) {
        fprintf(stderr, "%s: expected USB HID device 0168:0821.\n", device);
        close(fd);
        return 1;
    }

    // The verified device has unnumbered 64-byte input and output reports.
    static const uint8_t expected_descriptor[] = {
        0x05, 0x01, 0x09, 0x00, 0xa1, 0x01, 0x15, 0x00, 0x25, 0xff, 0x19, 0x01, 0x29, 0x08,
        0x95, 0x40, 0x75, 0x08, 0x81, 0x02, 0x19, 0x01, 0x29, 0x08, 0x91, 0x02, 0xc0
    };
    int size = 0;
    struct hidraw_report_descriptor descriptor = { .size = sizeof(expected_descriptor) };
    if (ioctl(fd, HIDIOCGRDESCSIZE, &size) < 0 || size != sizeof(expected_descriptor) ||
        ioctl(fd, HIDIOCGRDESC, &descriptor) < 0 || descriptor.size != sizeof(expected_descriptor) ||
        memcmp(descriptor.value, expected_descriptor, sizeof(expected_descriptor)) != 0) {
        fprintf(stderr, "%s: unexpected USB HID report descriptor.\n", device);
        close(fd);
        return 1;
    }

    *session = (struct session){ .fd = fd, .usb = true, .usb_device = device };
    if (reset_deadline(session) != 0) {
        close(fd);
        session->fd = -1;
        return 1;
    }
    return 0;
}

bool identify_mini_link_endpoint(struct session *session, const char *firmware, char identity[SHA256_HEX_SIZE + 1])
{
    if (!session->usb || !mini_firmware_for(firmware) || flock(session->fd, LOCK_EX | LOCK_NB) != 0)
        return false;

    char physical[128] = {0}, serial[128] = {0};
    int physical_length = ioctl(session->fd, HIDIOCGRAWPHYS(sizeof(physical) - 1), physical);
    if (physical_length <= 0 || (size_t)physical_length >= sizeof(physical) - 1 || !*physical)
        return false;
#ifdef HIDIOCGRAWUNIQ
    if (ioctl(session->fd, HIDIOCGRAWUNIQ(sizeof(serial) - 1), serial) < 0)
        memset(serial, 0, sizeof(serial));
#endif
    // Include both interface path and hardware serial when supplied by Linux.
    uint8_t fingerprint[sizeof(physical) + sizeof(serial) + 32] = {0};
    size_t node_length = strlen(session->usb_device);
    if (node_length >= 32)
        return false;
    memcpy(fingerprint, physical, sizeof(physical));
    memcpy(fingerprint + sizeof(physical), serial, sizeof(serial));
    memcpy(fingerprint + sizeof(physical) + sizeof(serial), session->usb_device, node_length);
    sha256_hex(fingerprint, sizeof(fingerprint), identity);
    session->mini_link_session = true;
    return true;
}
#endif

static int transfer(int fd, uint8_t *buffer, size_t size, size_t *offset, bool sending, int64_t deadline)
{
    while (*offset < size) {
        if (wait_for(fd, sending ? POLLOUT : POLLIN, deadline, true) < 0)
            return -1;
        size_t remaining = size - *offset;
        ssize_t count = sending ? send(fd, buffer + *offset, remaining, MSG_NOSIGNAL)
                                : recv(fd, buffer + *offset, remaining, 0);
        if (count < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)
                continue;
            return -1;
        }
        if (count == 0) {
            errno = ECONNRESET;
            return -1;
        }
        *offset += (size_t)count;
    }
    return 0;
}

#ifdef DSP408_ENABLE_USB
static ssize_t transfer_usb_report(int fd, uint8_t *report, size_t size, bool sending, int64_t deadline)
{
    for (;;) {
        if (wait_for(fd, sending ? POLLOUT : POLLIN, deadline, false) < 0)
            return -1;
        ssize_t count = sending ? write(fd, report, size) : read(fd, report, size);
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK))
            continue;
        if (count == 0) {
            errno = ECONNRESET;
            return -1;
        }
        return count;
    }
}
#endif

static uint8_t checksum(const uint8_t *bytes, size_t size)
{
    uint8_t value = 0;
    for (size_t i = 0; i < size; i++)
        value ^= bytes[i];
    return value;
}

static const char *invalid_response(const char *error)
{
    errno = EPROTO;
    return error;
}

static const char *validate_response(const uint8_t *response)
{
    size_t payload_size = response[4];
    size_t trailer = HEADER_SIZE + payload_size;
    if (response[trailer] != DLE || response[trailer + 1] != ETX)
        return invalid_response("invalid frame end");
    if (checksum(response, trailer + 2) != response[trailer + 2])
        return invalid_response("invalid checksum");
    if (payload_size == 0 || response[2] != 0x01 || response[3] != 0x00)
        return invalid_response("invalid response header");
    return NULL;
}

#ifdef DSP408_ENABLE_USB
static const char *read_usb_response(struct session *session, int64_t deadline)
{
    uint8_t *response = session->response;
    ssize_t count = transfer_usb_report(session->fd, response, USB_REPORT_SIZE, false, deadline);
    if (count < 0)
        return strerror(errno);
    if (count < HEADER_SIZE || response[0] != DLE || response[1] != STX)
        return invalid_response("invalid USB DSP frame start");
    if (HEADER_SIZE + response[4] + TRAILER_SIZE > count)
        return invalid_response("truncated USB DSP frame");
    // Some devices retain residual bytes after the declared inner frame.
    return validate_response(response);
}
#endif

static const char *read_response(struct session *session, int64_t deadline)
{
#ifdef DSP408_ENABLE_USB
    if (session->usb)
        return read_usb_response(session, deadline);
#endif
    uint8_t *response = session->response;
    size_t *received = &session->response_received;
    if (transfer(session->fd, response, HEADER_SIZE, received, false, deadline) < 0)
        return strerror(errno);
    if (response[0] != DLE || response[1] != STX) {
        *received = 0;
        return invalid_response("invalid frame start");
    }

    size_t payload_size = response[4];
    size_t trailer = HEADER_SIZE + payload_size;
    if (transfer(session->fd, response, trailer + TRAILER_SIZE, received, false, deadline) < 0)
        return strerror(errno);
    *received = 0;
    const char *error = validate_response(response);
    if (error == NULL && response[HEADER_SIZE] == METER_INFO) {
        if (response[4] == session->pending_meter_length)
            session->pending_meter_length = 0;
        if (session->loan && response[4] == FIR_METER_PAYLOAD_SIZE) {
            // A borrower can discard an expired sample while awaiting a control response.
            const char observed = LOAN_METER_REPLY;
            send(session->loan->control, &observed, 1, MSG_DONTWAIT | MSG_NOSIGNAL);
        }
    }
    return error;
}

int await_dsp_session_ready(struct session *session)
{
    enum { SESSION_READY = 0xBE, READY_WAIT_MS = 500 };
    int64_t now = monotonic_ms();
    if (now < 0) {
        perror("DSP timer");
        return -1;
    }
    for (;;) {
        const char *error = read_response(session, now + READY_WAIT_MS);
        if (error != NULL) {
            // Warm reconnects may omit the marker. Keep any partial frame for the handshake.
            if (errno == ETIMEDOUT)
                return 0;
            fprintf(stderr, "DSP readiness: %s\n", error);
            return -1;
        }
        if (session->response[4] == 1 && session->response[HEADER_SIZE] == SESSION_READY)
            return 1;
    }
}

#ifdef DSP408_ENABLE_USB
static bool usb_request_allowed(const struct session *session, const uint8_t *body, uint8_t size)
{
    if (size == 1)
        return body[0] == HANDSHAKE || body[0] == DEVICE_INFO || body[0] == SYSTEM_INFO || body[0] == METER_INFO ||
               body[0] == ACTIVE_PRESET_SLOT_CMD || body[0] == PRESET_AVAILABILITY ||
               (session->usb_preset_mode != IDENTIFY && body[0] == SESSION_CONFIRM);
    if (session->usb_preset_mode == STORE_PRESET) {
        if (size == 1 + PRESET_NAME_SIZE && body[0] == SET_PRESET_NAME_CMD)
            return true;
        if (size == 2 && body[0] == STORE_PRESET_CMD && body[1] > 0 && body[1] <= session->usb_preset_slots)
            return true;
    }
    return size == 2 && ((body[0] == READ_BLOCK && body[1] < FIR_BLOCK_COUNT) ||
                         (body[0] == PRESET_DIRECTORY && body[1] < MINI_PRESET_COUNT) ||
                         (session->usb_preset_mode == RECALL_PRESET && body[0] == RECALL_PRESET_CMD &&
                          body[1] <= session->usb_preset_slots));
}

static bool usb_mini_link_request(const uint8_t *body, uint8_t size)
{
    if (size == 1)
        return body[0] == SESSION_CONFIRM;
    if (size != 3 || body[0] != WRITE_LINK_ROW || body[1] >= OUT_1 + MINI_OUTPUT_COUNT || body[2] > 0x0f)
        return false;
    unsigned self = 1u << (body[1] % MINI_OUTPUT_COUNT);
    return body[2] == 0 || ((body[2] & self) != 0 && (body[2] & (self - 1)) == 0);
}
#endif

static int send_request(struct session *session, const uint8_t *body, uint8_t size, int64_t deadline, bool mini_link_edit)
{
    uint8_t request[MAX_FRAME_SIZE] = { DLE, STX, 0x00, 0x01, size };
    size_t trailer = HEADER_SIZE + size;
    memcpy(request + HEADER_SIZE, body, size);
    request[trailer] = DLE;
    request[trailer + 1] = ETX;
    request[trailer + 2] = checksum(request, trailer + 2);
#ifdef DSP408_ENABLE_USB
    if (session->usb) {
        bool allowed = mini_link_edit ? session->mini_link_session && usb_mini_link_request(body, size) :
                                       usb_request_allowed(session, body, size);
        if (!allowed) {
            errno = ENOTSUP;
            return -1;
        }
        uint8_t report[1 + USB_REPORT_SIZE] = {0};
        memcpy(report + 1, request, trailer + TRAILER_SIZE);
        ssize_t count = transfer_usb_report(session->fd, report, sizeof(report), true, deadline);
        if (count == sizeof(report))
            return 0;
        if (count >= 0)
            errno = EIO;
        return -1;
    }
#endif
    if (mini_link_edit) {
        errno = ENOTSUP;
        return -1;
    }
    size_t sent = 0;
    return transfer(session->fd, request, trailer + TRAILER_SIZE, &sent, true, deadline);
}

void send_dsp_session_end(struct session *session)
{
    enum { SESSION_END = 0x11, CLOSE_WAIT_MS = 300 };
    const uint8_t command = SESSION_END;
    int64_t now = monotonic_ms();
    if (now < 0 || send_request(session, &command, 1, now + CLOSE_WAIT_MS, false) < 0)
        return;

    // The FIR408 can close the socket without a protocol acknowledgment.
    while (read_response(session, now + CLOSE_WAIT_MS) == NULL) {
    }
}

static const char *await_reply(struct session *session, const uint8_t *body, uint8_t size, uint8_t expected)
{
    // Announcements and duplicate replies can arrive before the expected reply.
    uint8_t *response = session->response;
    for (;;) {
        const char *error = read_response(session, session->deadline);
        if (error != NULL) {
#ifdef DSP408_ENABLE_USB
            if (session->usb && errno == EPROTO)
                continue;
#endif
            return error;
        }
        if (response[HEADER_SIZE] != expected)
            continue;
        if (expected == BLOCK_DATA && response[4] < 2)
            return invalid_response("response is missing the block number");
        if (expected == PRESET_DIRECTORY && response[4] != 2 + PRESET_NAME_SIZE)
            return invalid_response("unexpected preset name reply length");
        if ((expected == BLOCK_DATA || expected == PRESET_DIRECTORY) &&
            response[HEADER_SIZE + 1] != body[1])
            continue;
        if (expected == READ_FIR_WINDOW) {
            if (response[4] != FIR_WINDOW_REPLY_SIZE)
                return invalid_response("unexpected FIR window reply length");
            // The response echoes the two index bytes in the opposite order.
            if (size < 4 || response[HEADER_SIZE + 1] != body[1] ||
                response[HEADER_SIZE + 2] != body[3] ||
                response[HEADER_SIZE + 3] != body[2])
                continue;
        }
        return NULL;
    }
}

static const char *exchange_request(struct session *session, const uint8_t *body, uint8_t size, uint8_t expected,
                                    bool mini_link_edit)
{
    if (send_request(session, body, size, session->deadline, mini_link_edit) < 0) {
        int error = errno;
        const char *message = strerror(error);
        // Retrying after a partially transmitted frame would corrupt the stream.
        errno = error == ETIMEDOUT ? EIO : error;
        return message;
    }
    return await_reply(session, body, size, expected);
}

const char *exchange(struct session *session, const uint8_t *body, uint8_t size, uint8_t expected)
{
    return exchange_request(session, body, size, expected, false);
}

#ifdef DSP408_ENABLE_USB
const char *exchange_mini_link_edit(struct session *session, const uint8_t *body, uint8_t size)
{
    return exchange_request(session, body, size, WRITE_ACK, true);
}
#endif

const char *confirm_dsp_session(struct session *session, bool already_sent)
{
    const uint8_t command = SESSION_CONFIRM;
    const char *error = already_sent ? await_reply(session, NULL, 0, WRITE_ACK) :
                        exchange(session, &command, 1, WRITE_ACK);
    if (error == NULL && session->response[4] != 1)
        return invalid_response("unexpected session confirmation ACK length");
    return error;
}

static const char *query(struct session *session, uint8_t command)
{
    return exchange(session, &command, 1, command);
}

static bool read_identity(const uint8_t *response, char name[UINT8_MAX])
{
    size_t length = 0;
    for (size_t i = 1; i < response[4]; i++) {
        uint8_t byte = response[HEADER_SIZE + i];
        if (byte == 0 || (length == 0 && byte == ' '))
            continue;
        if (byte < 0x20 || byte > 0x7e)
            return false;
        name[length++] = (char)byte;
    }
    while (length > 0 && name[length - 1] == ' ')
        length--;
    name[length] = '\0';
    return length > 0;
}

const char *discard_pending_responses(struct session *session)
{
    struct pollfd pending = {.fd = session->fd, .events = POLLIN};
    for (unsigned count = 0; ; count++) {
        if (session->response_received == 0) {
            int ready = poll(&pending, 1, 0);
            if (ready == 0)
                return NULL;
            if (ready < 0)
                return strerror(errno);
        }
        if (count == 16)
            return invalid_response("too many extra DSP replies");

        // Before the next request, any buffered reply belongs to an older transaction.
        const char *error = read_response(session, session->deadline);
        if (error != NULL) {
#ifdef DSP408_ENABLE_USB
            if (session->usb && errno == EPROTO)
                continue;
#endif
            return error;
        }
    }
}

const struct compact_dsp_profile *compact_dsp_profile_for(const char *firmware)
{
    static const struct compact_dsp_profile profiles[] = {
        {"DSP204 V0104", 15, 24, 4, 12, true},
        {"DSP206 V0104", 19, 28, 6, 16, true},
        {"DSP204 V0104P", 15, 24, 4, 12, false},
        {"DSP206 V0104P", 19, 28, 6, 16, false},
    };
    for (size_t i = 0; i < sizeof(profiles) / sizeof(profiles[0]); i++) {
        if (strcmp(firmware, profiles[i].firmware) == 0)
            return &profiles[i];
    }
    return NULL;
}

const char *classic_meter_firmware_for(const char *firmware)
{
    if (strcasecmp(firmware, dsp408_v0104_firmware) == 0)
        return dsp408_v0104_firmware;
    if (strcmp(firmware, dsp408_v0104p_firmware) == 0)
        return dsp408_v0104p_firmware;
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(firmware);
    return compact ? compact->firmware : NULL;
}

const char *mini_firmware_for(const char *firmware)
{
    static const char *const profiles[] = {"4x4MINI V010", "4x4MINIPRO V010"};
    for (size_t i = 0; i < sizeof(profiles) / sizeof(profiles[0]); i++) {
        if (strcmp(firmware, profiles[i]) == 0)
            return profiles[i];
    }
    return NULL;
}

const char *query_meters(struct session *session, const char *name)
{
    uint8_t payload_length;
    if (strcasecmp(name, supported_firmware) == 0 || strcasecmp(name, fir408_v0115p_firmware) == 0)
        payload_length = FIR_METER_PAYLOAD_SIZE;
    else if (classic_meter_firmware_for(name))
        payload_length = V0104_METER_PAYLOAD_SIZE;
#ifdef DSP408_ENABLE_USB
    else if (session->usb && mini_firmware_for(name))
        payload_length = MINI_METER_PAYLOAD_SIZE;
#endif
    else
        return "no known meter format for this device identity";

    // Meter replies have no request identifier. Retire an expired request before sending another.
    while (session->pending_meter_length != 0) {
        const char *error = read_response(session, session->deadline);
        if (error != NULL)
            return error;
    }
    const char *error = discard_pending_responses(session);
    if (error != NULL)
        return error;

    error = query(session, METER_INFO);
    if (error != NULL) {
        if (errno == ETIMEDOUT)
            session->pending_meter_length = payload_length;
        return error;
    }
    if (session->response[4] != payload_length)
        return "unexpected meter reply length";
    return NULL;
}

static const char *query_block_size(struct session *session, uint8_t block, unsigned data_size)
{
    uint8_t body[] = { READ_BLOCK, block };
    const char *error = exchange(session, body, sizeof(body), BLOCK_DATA);
    if (error != NULL)
        return error;
    if (session->response[4] != 2 + data_size)
        return invalid_response("unexpected block reply length");
    return NULL;
}

unsigned configuration_block_size(unsigned block, bool v0104)
{
    unsigned count = v0104 ? V0104_BLOCK_COUNT : FIR_BLOCK_COUNT;
    unsigned last_size = v0104 ? V0104_LAST_BLOCK_SIZE : FIR_LAST_BLOCK_SIZE;
    return block == count - 1 ? last_size : BLOCK_DATA_SIZE;
}

const char *query_mini_block(struct session *session, uint8_t block)
{
    if (block >= MINI_BLOCK_COUNT)
        return invalid_response("configuration block is outside the Mini readback data");
    unsigned data_size = block == MINI_BLOCK_COUNT - 1 ? MINI_LAST_BLOCK_SIZE : BLOCK_DATA_SIZE;
    return query_block_size(session, block, data_size);
}

const char *query_v0104_block(struct session *session, uint8_t block)
{
    return query_block_size(session, block, configuration_block_size(block, true));
}

unsigned compact_configuration_block_size(unsigned block, const struct compact_dsp_profile *compact)
{
    return block + 1 == compact->block_count ? compact->final_block_size : BLOCK_DATA_SIZE;
}

const char *query_compact_block(struct session *session, uint8_t block, const struct compact_dsp_profile *compact)
{
    return query_block_size(session, block, compact_configuration_block_size(block, compact));
}

unsigned compact_gain_address(unsigned channel)
{
    return channel < OUT_1 ? 148 + 140 * channel : 388 + 100 * (channel - OUT_1);
}

unsigned compact_link_address(unsigned channel)
{
    return compact_gain_address(channel) + 6;
}

const char *query_compact_links(struct session *session, const struct compact_dsp_profile *compact,
                                       unsigned first, unsigned count, uint16_t *links)
{
    for (unsigned index = 0; index < count; index++) {
        unsigned address = compact_link_address(first + index);
        const char *error = query_compact_block(session, (uint8_t)(address / BLOCK_DATA_SIZE), compact);
        if (error != NULL)
            return error;
        links[index] = (uint16_t)read_u16(session->response + HEADER_SIZE + 2 + address % BLOCK_DATA_SIZE);
    }
    return NULL;
}

bool compact_channel_independent(const uint16_t *links, unsigned count, unsigned index)
{
    unsigned selected_bit = 1u << index;
    unsigned bank_mask = (1u << count) - 1;
    if (links[index] != selected_bit)
        return false;
    for (unsigned peer = 0; peer < count; peer++) {
        if ((links[peer] & ~bank_mask) || (peer != index && (links[peer] & selected_bit)))
            return false;
    }
    return true;
}

bool compact_link_bank_valid(const uint16_t *links, unsigned count)
{
    unsigned covered = 0;
    unsigned bank_mask = (1u << count) - 1;
    for (unsigned index = 0; index < count; index++) {
        unsigned bit = 1u << index;
        unsigned group = links[index];
        if (covered & bit) {
            if (group != 0)
                return false;
        } else {
            if (!(group & bit) || (group & (covered | ~bank_mask)))
                return false;
            covered |= group;
        }
    }
    return covered == bank_mask;
}

const char *query_block(struct session *session, uint8_t block)
{
    unsigned size = configuration_block_size(block, false);
    if (session->cached_config) {
        if (block >= FIR_BLOCK_COUNT)
            return "invalid cached block";
        memcpy(session->response + HEADER_SIZE + 2, session->cached_config + block * BLOCK_DATA_SIZE, size);
        return NULL;
    }
    const char *error = query_block_size(session, block, size);
    if (error == NULL && session->capture && block < FIR_BLOCK_COUNT) {
        memcpy(session->capture->config + block * BLOCK_DATA_SIZE, session->response + HEADER_SIZE + 2, size);
        session->capture->blocks |= UINT32_C(1) << block;
    }
    return error;
}

static size_t frame_size(const uint8_t *frame)
{
    return HEADER_SIZE + frame[4] + TRAILER_SIZE;
}

const char *query_handshake_frame(struct session *session, uint8_t command, char name[UINT8_MAX],
                                  uint8_t frame[MAX_FRAME_SIZE])
{
    const char *error = query(session, command);
    if (error != NULL)
        return error;
    if (command == DEVICE_INFO && !read_identity(session->response, name))
        return invalid_response("invalid device identity");
    if (frame != NULL)
        memcpy(frame, session->response, frame_size(session->response));
    return NULL;
}

int read_handshake(struct session *session, char name[UINT8_MAX], uint8_t frames[][MAX_FRAME_SIZE])
{
    for (size_t i = 0; i < sizeof(handshake) / sizeof(handshake[0]); i++) {
        uint8_t command = handshake[i].command;
        const char *error = query_handshake_frame(session, command, name, frames ? frames[i] : NULL);
        if (error != NULL) {
            fprintf(stderr, "DSP query 0x%02x: %s\n", (unsigned)command, error);
            return 1;
        }
    }
    return 0;
}

static void print_hex(const uint8_t *bytes, size_t size)
{
    const char digits[] = "0123456789ABCDEF";
    char hex[2 * MAX_FRAME_SIZE + 1];
    for (size_t i = 0; i < size; i++) {
        hex[2 * i] = digits[bytes[i] >> 4];
        hex[2 * i + 1] = digits[bytes[i] & 0x0f];
    }
    hex[2 * size] = '\0';
    fputs(hex, stdout);
}

static void print_frame_json(const uint8_t *frame)
{
    // The DSP Raider payload includes the three inner header bytes.
    size_t payload_size = HEADER_SIZE - 2 + frame[4];
    printf("\"cmd\": \"0x%02X\", \"len\": %zu, \"payload_hex\": \"", (unsigned)frame[HEADER_SIZE], payload_size);
    print_hex(frame + 2, payload_size);
    fputs("\", \"raw_hex\": \"", stdout);
    print_hex(frame, frame_size(frame));
    putchar('"');
}

int dump_configuration(struct session *session, uint8_t handshake_frames[][MAX_FRAME_SIZE], const char *firmware)
{
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(firmware);
    bool v0104 = strcmp(firmware, dsp408_v0104_firmware) == 0;
    bool mini = mini_firmware_for(firmware) != NULL;
    uint8_t *system = handshake_frames[HANDSHAKE_FRAME_COUNT - 1];
    if (system[4] == 0) {
        if (reset_deadline_with_timeout(session, 500) != 0)
            return 1;
        const char *error = query_handshake_frame(session, SYSTEM_INFO, NULL, system);
        if (error != NULL) {
            int status = errno == ETIMEDOUT && session->response_received == 0 ? DSP_SYSTEM_INFO_UNAVAILABLE : 1;
            fprintf(stderr, "DSP system information: %s\n", error);
            return status;
        }
        if (system[4] != FIR_SYSTEM_INFO_SIZE) {
            fputs("DSP system information: unexpected reply length\n", stderr);
            return 1;
        }
        if (reset_deadline(session) != 0)
            return 1;
    }

    unsigned block_count = FIR_BLOCK_COUNT;
    if (mini)
        block_count = MINI_BLOCK_COUNT;
    else if (compact)
        block_count = compact->block_count;
    else if (v0104)
        block_count = V0104_BLOCK_COUNT;
    uint8_t blocks[FIR_BLOCK_COUNT][HEADER_SIZE + 2 + BLOCK_DATA_SIZE + TRAILER_SIZE];
    for (unsigned block = 0; block < block_count; block++) {
        const char *error;
        if (mini) {
            error = query_mini_block(session, (uint8_t)block);
        } else if (compact) {
            error = query_compact_block(session, (uint8_t)block, compact);
        } else {
            error = v0104 ? query_v0104_block(session, (uint8_t)block) : query_block(session, (uint8_t)block);
        }
        if (error != NULL) {
            fprintf(stderr, "DSP block 0x%02X: %s\n", block, error);
            return 1;
        }
        memcpy(blocks[block], session->response, frame_size(session->response));
    }

    puts("{\n  \"ok\": true,\n  \"handshake\": {");
    for (size_t i = 0; i < sizeof(handshake) / sizeof(handshake[0]); i++) {
        printf("%s    \"%s\": {", i == 0 ? "" : ",\n", handshake[i].field);
        print_frame_json(handshake_frames[i]);
        putchar('}');
    }
    puts("\n  },\n  \"blocks\": [");
    for (unsigned block = 0; block < block_count; block++) {
        printf("%s    {\"block\": \"0x%02X\", \"read_block_index\": %u, ", block == 0 ? "" : ",\n", block, block);
        print_frame_json(blocks[block]);
        putchar('}');
    }
    printf("\n  ],\n  \"summary\": {\"blocks_total\": %u}\n}\n", block_count);
    if (fflush(stdout) == EOF || ferror(stdout)) {
        fputs("DSP dump: Failed to write JSON output\n", stderr);
        return 1;
    }
    return 0;
}

enum configuration_layout { CONFIG_FIR, CONFIG_V0104, CONFIG_MINI };

static const char *query_configuration_record(struct session *session, unsigned address,
                                               uint8_t *record, unsigned size, enum configuration_layout layout,
                                               const struct compact_dsp_profile *compact)
{
    bool v0104 = layout == CONFIG_V0104;
    bool mini = layout == CONFIG_MINI;
    unsigned config_size = compact ? (compact->block_count - 1) * BLOCK_DATA_SIZE + compact->final_block_size
                                   : mini ? MINI_CONFIG_SIZE : v0104 ? V0104_CONFIG_SIZE : FIR_CONFIG_SIZE;
    if (address > config_size || size > config_size - address)
        return "configuration field is outside the readback data";
    const uint8_t *data = session->response + HEADER_SIZE + 2;
    while (size > 0) {
        unsigned block = address / BLOCK_DATA_SIZE;
        unsigned data_size;
        const char *error;
        if (compact) {
            data_size = compact_configuration_block_size(block, compact);
            error = query_compact_block(session, (uint8_t)block, compact);
        } else if (mini) {
            data_size = block == MINI_BLOCK_COUNT - 1 ? MINI_LAST_BLOCK_SIZE : BLOCK_DATA_SIZE;
            error = query_mini_block(session, (uint8_t)block);
        } else {
            data_size = configuration_block_size(block, v0104);
            error = v0104 ? query_v0104_block(session, (uint8_t)block) : query_block(session, (uint8_t)block);
        }
        if (error != NULL)
            return error;
        unsigned offset = address % BLOCK_DATA_SIZE;
        unsigned length = data_size - offset;
        if (length > size)
            length = size;
        memcpy(record, data + offset, length);
        record += length;
        address += length;
        size -= length;
    }
    return NULL;
}

const char *query_record(struct session *session, unsigned address, uint8_t *record, unsigned size)
{
    return query_configuration_record(session, address, record, size, CONFIG_FIR, NULL);
}

const char *query_v0104_record(struct session *session, unsigned address, uint8_t *record, unsigned size)
{
    return query_configuration_record(session, address, record, size, CONFIG_V0104, NULL);
}

const char *query_mini_record(struct session *session, unsigned address, uint8_t *record, unsigned size)
{
    return query_configuration_record(session, address, record, size, CONFIG_MINI, NULL);
}

const char *query_compact_record(struct session *session, const struct compact_dsp_profile *compact,
                                 unsigned address, uint8_t *record, unsigned size)
{
    return query_configuration_record(session, address, record, size, CONFIG_V0104, compact);
}

bool write_ack_sized(struct session *session, enum mode mode, unsigned channel, const uint8_t *body, unsigned size)
{
    const char *error = exchange(session, body, size, WRITE_ACK);
    if (error == NULL && session->response[4] != 1)
        error = "unexpected ACK length";
    if (error == NULL)
        return true;
    fprintf(stderr, "%s %s: DSP ACK is missing or invalid (%s). "
                    "The setting may have changed.\n",
            channels[channel], settings[mode].name, error);
    return false;
}

bool write_ack(struct session *session, enum mode mode, unsigned channel, const uint8_t *body)
{
    return write_ack_sized(session, mode, channel, body, settings[mode].size);
}
