#define _GNU_SOURCE

#include "dsp408.h"
#include "dsp408-accounts.h"
#include "dsp408-broker.h"
#include "dsp408-cache.h"
#include "dsp408-daemon.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

enum { FORM_LIMIT = 512, RESPONSE_LIMIT = 16 * 1024 };
enum {
    FIELD_OP, FIELD_CHANNEL, FIELD_VALUE, FIELD_ARG1, FIELD_SETTINGS_VERSION = FIELD_ARG1 + 7,
    FIELD_READBACK, FIELD_OCCUPIED, FIELD_FADER_GUARD, FIELD_FADER_TARGET, FIELD_COUNT
};
enum {
    HAS_OP = 1u << FIELD_OP, HAS_CHANNEL = 1u << FIELD_CHANNEL, HAS_VALUE = 1u << FIELD_VALUE,
    HAS_ARG1 = 1u << FIELD_ARG1, HAS_SETTINGS_VERSION = 1u << FIELD_SETTINGS_VERSION,
    HAS_READBACK = 1u << FIELD_READBACK, HAS_OCCUPIED = 1u << FIELD_OCCUPIED,
    HAS_FADER_GUARD = 1u << FIELD_FADER_GUARD, HAS_FADER_TARGET = 1u << FIELD_FADER_TARGET
};
enum {
    CHANNEL_WRITE_FIELDS = HAS_OP | HAS_CHANNEL | HAS_VALUE,
    PRESET_RECALL_FIELDS = HAS_OP | HAS_VALUE,
    PRESET_STORE_FIELDS = PRESET_RECALL_FIELDS | (1u << FIELD_ARG1) | (1u << (FIELD_ARG1 + 1)),
    WLAN_CONNECT_FIELDS = CHANNEL_WRITE_FIELDS | (1u << FIELD_ARG1) | (1u << (FIELD_ARG1 + 1)),
};

static const char *const form_keys[FIELD_COUNT] = {
    "op", "channel", "value", "arg1", "arg2", "arg3", "arg4", "arg5", "arg6", "arg7",
    "settings_version", "readback", "occupied", "fader_guard", "fader_target"
};

static const struct read_operation {
    const char *name, *option;
    unsigned operands;
    enum { JSON, TEXT, LOCAL_JSON, CACHED_JSON = 4, CACHED_TEXT = CACHED_JSON | TEXT,
           CACHED_PRESETS = 8, CACHED_PRESETS_TEXT = CACHED_PRESETS | TEXT,
           VERSIONED_CACHED_JSON = CACHED_JSON | 16, STATUS_WITH_METERS = 32,
           USB_READ = 64, USB_ONLY_READ = USB_READ | 128 } response;
} read_operations[] = {
    { "status", "--status", 0, STATUS_WITH_METERS | USB_READ },
    { "channel-status", "--channel-status", 0, CACHED_JSON | USB_READ },
    { "meters", "--meters-json", 0, JSON | USB_READ },
    { "capabilities", "--capabilities", 0, LOCAL_JSON | USB_READ },
    { "matrix", "--matrix", 0, CACHED_TEXT | USB_READ },
    { "matrix-json", "--matrix-json", 0, VERSIONED_CACHED_JSON | USB_READ },
    { "mini-links", "--mini-links", 0, TEXT | USB_ONLY_READ },
    { "mini-links-json", "--mini-links-json", 0, JSON | USB_ONLY_READ },
    { "gates", "--gates", 0, CACHED_TEXT | USB_READ },
    { "gates-json", "--gates-json", 0, VERSIONED_CACHED_JSON | USB_READ },
    { "input-compressors", "--input-compressors", 0, CACHED_TEXT },
    { "input-compressors-json", "--input-compressors-json", 0, VERSIONED_CACHED_JSON },
    { "output-compressors", "--output-compressors", 0, TEXT | USB_READ },
    { "output-compressors-json", "--output-compressors-json", 0, JSON | USB_READ },
    { "limiters", "--limiters", 0, CACHED_TEXT | USB_READ },
    { "limiters-json", "--limiters-json", 0, VERSIONED_CACHED_JSON | USB_READ },
    { "test-tone", "--test-tone-json", 0, JSON | USB_READ },
    { "crossovers", "--crossovers", 0, CACHED_TEXT | USB_READ },
    { "crossovers-json", "--crossovers-json", 0, VERSIONED_CACHED_JSON | USB_READ },
    { "links-json", "--links-json", 0, VERSIONED_CACHED_JSON | USB_READ },
    { "fir", "--fir", 0, CACHED_TEXT },
    { "fir-json", "--fir-json", 0, VERSIONED_CACHED_JSON },
    { "presets", "--presets", 0, CACHED_PRESETS_TEXT | USB_READ },
    { "presets-json", "--presets-json", 0, CACHED_PRESETS | USB_READ },
    { "active-preset-slot", "--active-preset-slot", 0, JSON | USB_READ },
    { "names", "--names", 0, CACHED_TEXT | USB_READ },
    { "channels", "--channels", 0, CACHED_TEXT | USB_READ },
    { "clip", "--clip", 0, TEXT | USB_READ },
    { "peq", "--peq", HAS_CHANNEL, CACHED_TEXT },
    { "peq-json", "--peq-json", HAS_CHANNEL, VERSIONED_CACHED_JSON | USB_READ },
    { "fir-mode", "--fir-mode", HAS_CHANNEL, CACHED_TEXT },
    { "fir-mode-json", "--fir-mode-json", HAS_CHANNEL, VERSIONED_CACHED_JSON },
    { "preset-name", "--preset-name", HAS_VALUE, TEXT | USB_READ },
    { "preset-name-json", "--preset-name-json", HAS_VALUE, JSON | USB_READ },
    { "dump", "--dump", 0, JSON | USB_READ },
    { "fir-windows", "--fir-windows", HAS_CHANNEL, JSON },
    { "fir-backup", "--fir-backup", HAS_CHANNEL, JSON },
    { "fir-file-name", "--fir-file-name", HAS_CHANNEL, CACHED_JSON },
    { "fir-window", "--fir-window", HAS_CHANNEL | HAS_VALUE, JSON },
};

// Number of CLI operands after the channel, including the form's value field.
static const uint8_t write_operand_counts[SET_FIR_MODE + 1] = {
    [SET_GAIN] = 1, [SET_MUTE] = 1, [SET_DELAY] = 1, [SET_PHASE] = 1,
    [SET_ROUTE] = 1, [SET_MATRIX_GAIN] = 2, [SET_LIMITER] = 5, [SET_PEQ] = 6,
    [SET_CROSSOVER] = 3, [SET_GATE] = 4, [SET_INPUT_COMPRESSOR] = 7,
    [SET_OUTPUT_COMPRESSOR] = 5,
    [SET_NAME] = 1, [SET_FIR_GENERATOR] = 5, [SET_FIR_MODE] = 1,
};

static void response_headers(const char *status)
{
    printf("Status: %s\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n", status);
}

static int response_error(const char *status, const char *message)
{
    response_headers(status);
    printf("\r\n{\"ok\":false,\"error\":\"%s\"}\n", message);
    return 0;
}

static int method_not_allowed(bool usb)
{
    response_headers("405 Method Not Allowed");
    printf("Allow: %s\r\n\r\n{\"ok\":false,\"error\":\"HTTP method not allowed.\"}\n",
           usb ? "GET" : "GET, POST");
    return 0;
}

static bool operation_token(const char *operation)
{
    return *operation != '\0' && strspn(operation, "abcdefghijklmnopqrstuvwxyz0123456789-") == strlen(operation);
}

static int hex_digit(unsigned char byte)
{
    if (byte >= '0' && byte <= '9')
        return byte - '0';
    if (byte >= 'A' && byte <= 'F')
        return byte - 'A' + 10;
    if (byte >= 'a' && byte <= 'f')
        return byte - 'a' + 10;
    return -1;
}

static bool decode_form_component(char *component)
{
    char *decoded = component;
    for (const char *input = component; *input; input++) {
        unsigned char byte = (unsigned char)*input;
        if (byte == '+') {
            byte = ' ';
        } else if (byte == '%') {
            if (input[1] == '\0' || input[2] == '\0')
                return false;
            int high = hex_digit((unsigned char)input[1]);
            int low = hex_digit((unsigned char)input[2]);
            if (high < 0 || low < 0)
                return false;
            byte = (unsigned char)(high * 16 + low);
            input += 2;
        }
        if (byte < ' ' || byte == 0x7f)
            return false;
        *decoded++ = (char)byte;
    }
    *decoded = '\0';
    return true;
}

static bool utf8_content_type(const char *type, const char *media_type)
{
    if (!type)
        return false;
    type += strspn(type, " \t");
    size_t length = strlen(media_type);
    if (strncasecmp(type, media_type, length) != 0)
        return false;
    type += length;
    type += strspn(type, " \t");
    if (*type == '\0')
        return true;
    if (*type++ != ';')
        return false;

    type += strspn(type, " \t");
    static const char charset[] = "charset=";
    if (strncasecmp(type, charset, sizeof(charset) - 1) != 0)
        return false;
    type += sizeof(charset) - 1;

    const char *utf8 = *type == '"' ? "\"UTF-8\"" : "UTF-8";
    length = strlen(utf8);
    if (strncasecmp(type, utf8, length) != 0)
        return false;
    type += length;
    return type[strspn(type, " \t")] == '\0';
}

static bool read_post_form(char body[FORM_LIMIT + 1])
{
    const char *type = getenv("CONTENT_TYPE");
    const char *length_text = getenv("CONTENT_LENGTH");
    unsigned length;
    if (!utf8_content_type(type, "application/x-www-form-urlencoded") || !length_text ||
        !parse_integer(length_text, "Content-Length", 1, FORM_LIMIT, &length) ||
        fread(body, 1, length, stdin) != length || memchr(body, '\0', length))
        return false;
    body[length] = '\0';
    return true;
}

static bool read_fir_post(struct fir_import *import, const char *name)
{
    const char *type = getenv("CONTENT_TYPE");
    const char *length = getenv("CONTENT_LENGTH");
    unsigned size;
    if (!utf8_content_type(type, "text/plain") || !length ||
        !parse_integer(length, "FIR file size", 1, FIR_IMPORT_FILE_LIMIT, &size))
        return false;
    return parse_fir_import(import, name, "-", size);
}

static unsigned parse_form(char *body, const char *operation, const char *values[FIELD_COUNT])
{
    values[FIELD_OP] = operation;
    unsigned fields = operation ? HAS_OP : 0;
    if (*body == '\0')
        return fields;
    for (char *field = body; field;) {
        char *next = strchr(field, '&');
        if (next)
            *next++ = '\0';
        char *value = strchr(field, '=');
        if (!value)
            return 0;
        *value++ = '\0';
        if (!decode_form_component(field) || !decode_form_component(value))
            return 0;

        unsigned i = 0;
        while (i < FIELD_COUNT && strcmp(field, form_keys[i]) != 0)
            ++i;
        if (i == FIELD_COUNT || values[i])
            return 0;
        values[i] = value;
        fields |= 1u << i;
        field = next;
    }
    return values[FIELD_OP] && operation_token(values[FIELD_OP]) ? fields : 0;
}

static const struct read_operation *find_read(const char *operation)
{
    for (size_t i = 0; i < sizeof(read_operations) / sizeof(read_operations[0]); i++)
        if (strcmp(operation, read_operations[i].name) == 0)
            return &read_operations[i];
    return NULL;
}

static const char *write_operation_name(enum mode mode)
{
    return settings[mode].option + sizeof("--set-") - 1;
}

static unsigned write_fields(enum mode mode)
{
    return (1u << (FIELD_VALUE + write_operand_counts[mode])) - 1u;
}

static bool accepts_settings_version(enum mode mode)
{
    return mode == SET_ROUTE || mode == SET_MATRIX_GAIN || mode == SET_PEQ ||
           mode == SET_CROSSOVER || mode == SET_GATE || mode == SET_INPUT_COMPRESSOR ||
           mode == SET_LIMITER || mode == SET_FIR_MODE || mode == SET_FIR_GENERATOR || setting_readback_option(mode) != NULL;
}

static enum mode find_write(const char *operation)
{
    for (enum mode mode = SET_GAIN; mode <= SET_FIR_MODE; mode++)
        if (write_operand_counts[mode] && strcmp(operation, write_operation_name(mode)) == 0)
            return mode;
    return IDENTIFY;
}

static void print_api_parameters(unsigned fields)
{
    putchar('[');
    const char *separator = "";
    for (unsigned field = FIELD_CHANNEL; field < FIELD_COUNT; field++) {
        if (fields & (1u << field)) {
            printf("%s\"%s\"", separator, form_keys[field]);
            separator = ",";
        }
    }
    putchar(']');
}

static bool read_available_on_transport(const struct read_operation *read, bool usb)
{
    if (usb)
        return (read->response & USB_READ) != 0;
    return (read->response & USB_ONLY_READ) != USB_ONLY_READ;
}

static bool link_edit_operation(const char *operation)
{
    return operation && (strcmp(operation, "link-edit-capabilities") == 0 ||
                         strcmp(operation, "link-edit-preview") == 0 ||
                         strcmp(operation, "link-edit-apply") == 0);
}

static bool preset_write_operation(const char *operation)
{
    return strcmp(operation, "preset-recall") == 0 || strcmp(operation, "preset-store") == 0;
}

static bool account_read_operation(const char *operation)
{
    return operation && (!strcmp(operation, "status") || !strcmp(operation, "live-meters") ||
                         !strcmp(operation, "cached-status"));
}

static bool surface_settings_operation(const char *operation, const struct mapping_field *function)
{
    static const struct {
        enum mode mode;
        const char *read_operation;
    } records[] = {
        { SET_LIMITER, "limiters-json" }, { SET_ROUTE, "matrix-json" }, { SET_MATRIX_GAIN, "matrix-json" },
        { SET_PEQ, "peq-json" }, { SET_GATE, "gates-json" }, { SET_INPUT_COMPRESSOR, "input-compressors-json" },
    };
    if (!operation)
        return false;
    if (!strcmp(operation, "links-json"))
        return true;
    for (size_t i = 0; i < sizeof(records) / sizeof(*records); i++)
        if ((!function || function->mode == records[i].mode) && !strcmp(operation, records[i].read_operation))
            return true;
    return false;
}

struct surface_control_scope {
    const char *base, *runtime, *cookie, *id, *revision, *widget;
};

/* Parse the same physical value as the native command. Check both the user's
 * numeric request and the normalized step against the published policy. */
static bool mapped_value(const struct mapping_target *target, unsigned channel,
                         const char *const values[], double *requested, double *normalized)
{
    const struct mapping_field *field = target->field;
    enum mode mode = field->mode;
    const char *text = values[FIELD_VALUE + field->operand];
    unsigned raw, input = 0;
    bool numeric = true;
    if (mode == SET_PEQ) {
        struct peq_band peq;
        unsigned band;
        if (!parse_peq(values + FIELD_CHANNEL, channel, &band, &peq) || band != target->selector)
            return false;
        const double parameters[] = {0, frequency_hz(peq.frequency), peq_q(peq.q),
                                     PEQ_GAIN_MIN + peq.gain / 10.0, peq.type, peq.bypass};
        *normalized = parameters[field->operand];
        numeric = field->operand < 4;
    } else if (mode == SET_GATE || mode == SET_INPUT_COMPRESSOR || mode == SET_LIMITER) {
        if (field->operand == 0) {
            if (!parse_limiter_threshold(text, &raw))
                return false;
            *normalized = raw / 2.0 + DYNAMICS_THRESHOLD_MIN;
        } else if (mode == SET_INPUT_COMPRESSOR && field->operand == 5) {
            if (!parse_frequency(text, &raw))
                return false;
            *normalized = frequency_hz(raw);
        } else if (!parse_decimal(text, normalized)) {
            return false;
        }
    } else {
        if (!parse_setting(mode, values[FIELD_CHANNEL], values[FIELD_VALUE], text, &channel, &input, &raw))
            return false;
        if (mode == SET_MATRIX_GAIN && strcmp(values[FIELD_VALUE], channels[target->selector]))
            return false;
        numeric = mode == SET_GAIN || mode == SET_DELAY || mode == SET_MATRIX_GAIN;
        if (mode == SET_GAIN || mode == SET_MATRIX_GAIN)
            *normalized = gain_db(raw);
        else if (mode == SET_DELAY)
            *normalized = (double)raw / DELAY_STEPS_PER_MS;
        else if (mode == SET_ROUTE)
            *normalized = (raw & (1u << target->selector)) != 0;
        else
            *normalized = raw;
    }
    *requested = *normalized;
    return !numeric || parse_decimal(text, requested);
}

static unsigned account_channel_mask(const char *list)
{
    if (!strcmp(list, "*"))
        return (1u << CHANNEL_COUNT) - 1;
    unsigned mask = 0;
    for (unsigned i = 0; i < CHANNEL_COUNT; i++) {
        size_t length = strlen(channels[i]);
        for (const char *entry = list; ; ) {
            size_t end = strcspn(entry, ",");
            if (end == length && !strncmp(entry, channels[i], length))
                mask |= 1u << i;
            if (!entry[end])
                break;
            entry += end + 1;
        }
    }
    return mask;
}

static int respond_account_index(bool volume, bool has_meter_socket, bool usb)
{
    response_headers("200 OK");
    printf("\r\n{\"version\":1,\"openapi\":\"/openapi.json\",\"write_enabled\":%s,"
           "\"read\":{\"status\":{\"query\":[],\"response\":\"json\"}", volume ? "true" : "false");
    if (has_meter_socket)
        fputs(",\"live-meters\":{\"query\":[],\"response\":\"json\"}", stdout);
    if (has_meter_socket && !usb)
        fputs(",\"cached-status\":{\"query\":[],\"response\":\"json\"}", stdout);
    fputs("},\"write\":{", stdout);
    if (volume)
        fputs("\"gain\":{\"form\":[\"channel\",\"value\"],\"optional_form\":[\"settings_version\",\"readback\"]}", stdout);
    puts("}}");
    return 0;
}

static int respond_api_index(bool write_enabled, bool has_meter_socket, bool usb, bool scoped)
{
    response_headers("200 OK");
    printf("\r\n{\"version\":1,\"openapi\":\"/openapi.json\",\"write_enabled\":%s,\"read\":{",
           write_enabled ? "true" : "false");
    const char *separator = "";
    for (size_t i = 0; i < sizeof(read_operations) / sizeof(read_operations[0]); i++) {
        const struct read_operation *read = &read_operations[i];
        if (!read_available_on_transport(read, usb))
            continue;
        printf("%s\"%s\":{\"query\":", separator, read->name);
        separator = ",";
        print_api_parameters(read->operands);
        printf(",\"response\":\"%s\"}", read->response & TEXT ? "text" : "json");
    }
    if (has_meter_socket)
        fputs(",\"live-meters\":{\"query\":[],\"response\":\"json\"}", stdout);
    if (has_meter_socket && !usb)
        fputs(",\"cached-status\":{\"query\":[],\"response\":\"json\"},"
              "\"refresh-status\":{\"query\":[],\"response\":\"json\"}", stdout);
    if (write_enabled && !usb)
        fputs(",\"link-edit-capabilities\":{\"query\":[],\"response\":\"json\"}", stdout);
    if (write_enabled && !usb && !scoped)
        fputs(",\"wlan-status\":{\"query\":[],\"response\":\"json\"},"
              "\"wlan-scan\":{\"query\":[],\"response\":\"json\"}", stdout);
    fputs("},\"write\":{", stdout);
    if (write_enabled && !usb) {
        for (enum mode mode = SET_GAIN; mode <= SET_FIR_MODE; mode++) {
            if (!write_operand_counts[mode])
                continue;
            printf("%s\"%s\":{\"form\":", mode == SET_GAIN ? "" : ",", write_operation_name(mode));
            print_api_parameters(write_fields(mode));
            unsigned optional = (accepts_settings_version(mode) ? HAS_SETTINGS_VERSION : 0) |
                                (setting_readback_option(mode) ? HAS_READBACK : 0) |
                                (has_meter_socket && mapping_mode(mode) ? HAS_FADER_GUARD | HAS_FADER_TARGET : 0);
            if (optional) {
                fputs(",\"optional_form\":", stdout);
                print_api_parameters(optional);
            }
            putchar('}');
        }
        fputs(",\"test-tone-source\":{\"form\":[\"value\"]},"
              "\"test-tone-sine\":{\"form\":[\"value\"]},"
              "\"link-edit-preview\":{\"form\":[\"channel\",\"value\"]},"
              "\"link-edit-apply\":{\"form\":[\"value\",\"arg1\"]}", stdout);
    }
    if (write_enabled) {
        printf("%s\"preset-recall\":{\"form\":", usb ? "" : ",");
        print_api_parameters(PRESET_RECALL_FIELDS);
        printf(",\"optional_form\":[\"arg1\"%s]},\"preset-store\":{\"form\":", usb ? "" : ",\"settings_version\"");
        print_api_parameters(PRESET_STORE_FIELDS);
        printf(",\"optional_form\":[\"%s\"]}", usb ? "occupied" : "settings_version");
    }
    if (write_enabled && !usb) {
        fputs(",\"fir-upload\":{\"query\":", stdout);
        print_api_parameters(CHANNEL_WRITE_FIELDS);
        fputs(",\"optional_query\":[\"settings_version\"],\"content_type\":\"text/plain\"}", stdout);
    }
    if (write_enabled && !usb && !scoped) {
        fputs(",\"wlan-connect\":{\"form\":", stdout);
        print_api_parameters(WLAN_CONNECT_FIELDS);
        putchar('}');
    }
    puts("}}");
    return 0;
}

static int capture_cli(const char *args[], const char *input, char output[RESPONSE_LIMIT + 1], size_t *length,
                       const struct dsp_loan *loan, struct dsp_capture *capture, const uint8_t *cached_config)
{
    int input_fd = -1;
    if (input) {
        int pipe_fds[2];
        size_t size = strlen(input);
        if (size > _POSIX_PIPE_BUF || pipe(pipe_fds) < 0)
            return -1;
        ssize_t written = write(pipe_fds[1], input, size);
        close(pipe_fds[1]);
        input_fd = pipe_fds[0];
        if (written < 0 || (size_t)written != size) {
            close(input_fd);
            return -1;
        }
    }
    int output_pipe[2];
    if (pipe(output_pipe) < 0) {
        if (input_fd >= 0)
            close(input_fd);
        return -1;
    }

    pid_t child = fork();
    if (child == 0) {
        close(output_pipe[0]);
        if (input_fd >= 0 && input_fd != STDIN_FILENO) {
            if (dup2(input_fd, STDIN_FILENO) < 0)
                _exit(1);
            close(input_fd);
        }
        if (output_pipe[1] != STDOUT_FILENO) {
            if (dup2(output_pipe[1], STDOUT_FILENO) < 0)
                _exit(1);
            close(output_pipe[1]);
        }
        if (loan || cached_config) {
            int argc = 0;
            while (args[argc])
                argc++;
            int status = run_dsp_command(argc, (char **)args, loan, capture, cached_config);
            _exit(fflush(stdout) == EOF ? 1 : status);
        }
        execv(args[0], (char *const *)args);
        _exit(1);
    }
    if (input_fd >= 0)
        close(input_fd);
    close(output_pipe[1]);
    if (child < 0) {
        close(output_pipe[0]);
        return -1;
    }

    size_t captured = 0;
    ssize_t count = 0;
    while (captured <= RESPONSE_LIMIT) {
        count = read(output_pipe[0], output + captured, RESPONSE_LIMIT + 1 - captured);
        if (count < 0 && errno == EINTR)
            continue;
        if (count <= 0)
            break;
        captured += (size_t)count;
    }
    close(output_pipe[0]);

    int status;
    pid_t result;
    do {
        result = waitpid(child, &status, 0);
    } while (result < 0 && errno == EINTR);
    if (result < 0 || !WIFEXITED(status) || count < 0 || captured > RESPONSE_LIMIT)
        return -1;
    *length = captured;
    return WEXITSTATUS(status);
}

static void print_text_response(const char *output, size_t length)
{
    fputs("{\"text\":\"", stdout);
    for (size_t i = 0; i < length; i++) {
        unsigned char byte = (unsigned char)output[i];
        if (byte == '"' || byte == '\\') {
            putchar('\\');
            putchar(byte);
        } else if (byte < ' ') {
            printf("\\u%04x", (unsigned)byte);
        } else {
            putchar(byte);
        }
    }
    puts("\"}");
}

static bool json_space(unsigned char byte)
{
    return byte == ' ' || byte == '\t' || byte == '\n' || byte == '\r';
}

static bool json_object_complete(const char *output, size_t length)
{
    if (length < 2 || output[0] != '{')
        return false;

    // Check the structure of responses generated by the local helpers.
    char closing[32] = { '}' };
    size_t depth = 1;
    bool in_string = false;
    for (size_t index = 1; index < length; index++) {
        unsigned char byte = (unsigned char)output[index];
        if (in_string) {
            if (byte == '\\') {
                if (++index == length || (unsigned char)output[index] < ' ')
                    return false;
            } else if (byte == '"') {
                in_string = false;
            } else if (byte < ' ') {
                return false;
            }
        } else if (byte == '"') {
            in_string = true;
        } else if (byte == '{' || byte == '[') {
            if (depth == sizeof(closing))
                return false;
            closing[depth++] = byte == '{' ? '}' : ']';
        } else if (byte == '}' || byte == ']') {
            if (byte != closing[--depth])
                return false;
            if (depth == 0) {
                while (++index < length && json_space((unsigned char)output[index])) {
                }
                return index == length;
            }
        } else if (byte < ' ' && !json_space(byte)) {
            return false;
        }
    }
    return false;
}

struct json_span {
    const char *start, *end;
};

static const char *skip_json_space(const char *start, const char *end)
{
    while (start < end && json_space((unsigned char)*start))
        start++;
    return start;
}

// Bound each value in the already structure-checked output of the DSP process.
static struct json_span next_json_value(const char *start, const char *end)
{
    start = skip_json_space(start, end);
    const char *p = start;
    unsigned depth = 0;
    bool string = false;
    for (; p < end; p++) {
        if (string) {
            if (*p == '\\' && p + 1 < end)
                p++;
            else if (*p == '"')
                string = false;
        } else if (*p == '"') {
            string = true;
        } else if (*p == '{' || *p == '[') {
            depth++;
        } else if (*p == '}' || *p == ']') {
            if (!depth)
                break;
            depth--;
        } else if (!depth && (*p == ',' || *p == ':' || json_space((unsigned char)*p))) {
            break;
        }
    }
    return (struct json_span){ start, p };
}

static bool json_span_matches(struct json_span value, const char *text, bool quoted)
{
    size_t length = strlen(text);
    if (value.end - value.start != (ptrdiff_t)(length + (quoted ? 2 : 0)))
        return false;
    if (quoted && (*value.start != '"' || value.end[-1] != '"'))
        return false;
    return !memcmp(value.start + quoted, text, length);
}

static struct json_span json_member(struct json_span object, const char *name)
{
    if (object.start && object.start < object.end && *object.start == '{') {
        const char *p = object.start + 1;
        while (p < object.end) {
            struct json_span key = next_json_value(p, object.end);
            p = skip_json_space(key.end, object.end);
            if (p == object.end || *p != ':')
                break;
            struct json_span value = next_json_value(p + 1, object.end);
            if (json_span_matches(key, name, true))
                return value;
            p = skip_json_space(value.end, object.end);
            if (p == object.end || *p != ',')
                break;
            p++;
        }
    }
    return (struct json_span){ 0 };
}

static void write_json_span(FILE *out, struct json_span value)
{
    fwrite(value.start, 1, (size_t)(value.end - value.start), out);
}

static bool write_scoped_bank(FILE *out, struct json_span bank, const char *identity, unsigned mask)
{
    if (!bank.start || bank.start == bank.end || *bank.start != '[')
        return false;
    fputc('[', out);
    const char *separator = "";
    for (const char *p = skip_json_space(bank.start + 1, bank.end); p < bank.end && *p != ']'; p++) {
        struct json_span channel = next_json_value(p, bank.end);
        struct json_span id = json_member(channel, identity);
        if (!id.start)
            return false;
        for (unsigned i = 0; i < CHANNEL_COUNT; i++) {
            if ((mask & (1u << i)) && json_span_matches(id, channels[i], true)) {
                fputs(separator, out);
                write_json_span(out, channel);
                separator = ",";
                break;
            }
        }
        p = skip_json_space(channel.end, bank.end);
        if (p == bank.end || (*p != ',' && *p != ']'))
            return false;
        if (*p == ']')
            break;
    }
    fputc(']', out);
    return true;
}

static bool write_scoped_status(FILE *out, struct json_span status, unsigned mask)
{
    struct json_span firmware = json_member(status, "firmware");
    if (!firmware.start)
        return false;
    fputs("{\"firmware\":", out);
    write_json_span(out, firmware);
    fputs(",\"channels\":", out);
    if (!write_scoped_bank(out, json_member(status, "channels"), "id", mask))
        return false;
    fputc('}', out);
    return true;
}

static bool write_scoped_snapshot(FILE *out, struct json_span snapshot, unsigned mask)
{
    struct json_span status = json_member(snapshot, "status");
    if (!status.start)
        return write_scoped_status(out, snapshot, mask);
    const char *keys[] = { "state", "recorded_at", "settings_version" };
    fputc('{', out);
    for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); i++) {
        struct json_span value = json_member(snapshot, keys[i]);
        if (value.start) {
            fprintf(out, "\"%s\":", keys[i]);
            write_json_span(out, value);
            fputc(',', out);
        }
    }
    fputs("\"status\":", out);
    if (json_span_matches(status, "null", false))
        fputs("null", out);
    else if (!write_scoped_status(out, status, mask))
        return false;
    fputc('}', out);
    return true;
}

static int respond_status_json(const char *json, size_t length, unsigned mask)
{
    char scoped[RESPONSE_LIMIT + 1];
    if (mask) {
        FILE *out = fmemopen(scoped, sizeof(scoped), "w");
        if (!out)
            return response_error("503 Service Unavailable", "The DSP status is unavailable.");
        bool valid = write_scoped_snapshot(out, (struct json_span){ json, json + length }, mask);
        long count = ftell(out);
        if (fclose(out) == EOF || !valid || count <= 0 || count > RESPONSE_LIMIT)
            return response_error("503 Service Unavailable", "The DSP status is unavailable.");
        json = scoped;
        length = (size_t)count;
    }
    response_headers("200 OK");
    fputs("\r\n", stdout);
    fwrite(json, 1, length, stdout);
    return 0;
}

static int respond_surface_settings(const char *json, size_t length, int64_t version, unsigned mask, const char *operation)
{
    char scoped[RESPONSE_LIMIT + 1];
    const struct json_span source = { json, json + length };
    struct json_span firmware = json_member(source, "firmware");
    FILE *out = firmware.start ? fmemopen(scoped, sizeof(scoped), "w") : NULL;
    if (!out)
        return response_error("503 Service Unavailable", "The DSP settings snapshot is unavailable.");
    fprintf(out, "{\"settings_version\":\"%" PRId64 "\",\"firmware\":", version);
    write_json_span(out, firmware);
    bool valid = true;
    if (!strcmp(operation, "peq-json")) {
        struct json_span channel = json_member(source, "channel"), bands = json_member(source, "bands");
        valid = channel.start && bands.start;
        if (valid) {
            fputs(",\"channel\":", out);
            write_json_span(out, channel);
            fputs(",\"bands\":", out);
            write_json_span(out, bands);
        }
    } else {
        bool inputs = !strcmp(operation, "links-json") || !strcmp(operation, "gates-json") ||
                      !strcmp(operation, "input-compressors-json");
        if (inputs) {
            fputs(",\"inputs\":", out);
            valid = write_scoped_bank(out, json_member(source, "inputs"), "channel", mask);
        }
        if (!inputs || !strcmp(operation, "links-json")) {
            fputs(",\"outputs\":", out);
            valid = valid && write_scoped_bank(out, json_member(source, "outputs"), "channel", mask);
        }
    }
    fputs("}\n", out);
    long count = ftell(out);
    if (fclose(out) == EOF || !valid || count <= 0 || count > RESPONSE_LIMIT)
        return response_error("503 Service Unavailable", "The DSP settings snapshot is unavailable.");
    return respond_status_json(scoped, (size_t)count, 0);
}

static const char *wlan_action(const char *operation)
{
    if (!operation || strncmp(operation, "wlan-", 5) != 0)
        return NULL;
    const char *action = operation + 5;
    return strcmp(action, "status") == 0 || strcmp(action, "scan") == 0 || strcmp(action, "connect") == 0
         ? action : NULL;
}

static bool valid_wlan_settings(const char *const values[])
{
    const char *band = values[FIELD_CHANNEL], *ssid = values[FIELD_VALUE];
    const char *key = values[FIELD_ARG1], *channel = values[FIELD_ARG1 + 1];
    size_t ssid_length = strlen(ssid), key_length = strlen(key);
    if (ssid_length < 1 || ssid_length > 32 || strlen(channel) > 3 ||
        (key_length != 0 && (key_length < 8 || key_length > 63)))
        return false;
    for (size_t index = 0; index < key_length; index++)
        if (!printable_ascii((uint8_t)key[index]))
            return false;
    unsigned number;
    if (strcmp(band, "2g") == 0)
        return parse_integer(channel, "Wi-Fi channel", 1, 14, &number);
    return strcmp(band, "5g") == 0 && parse_integer(channel, "Wi-Fi channel", 32, 177, &number);
}

static int respond_wlan(const char *binary, const char *action, bool write, unsigned fields, const char *const values[])
{
    bool connect = strcmp(action, "connect") == 0;
    if (connect != write)
        return method_not_allowed(false);
    if (fields != (connect ? WLAN_CONNECT_FIELDS : HAS_OP) || (connect && !valid_wlan_settings(values)))
        return response_error("400 Bad Request", "Invalid Wi-Fi uplink request.");

    char helper[PATH_MAX];
    const char *slash = strrchr(binary, '/');
    size_t prefix_length = slash ? (size_t)(slash - binary + 1) : 0;
    static const char file[] = "dsp408-wlan.sh";
    if (prefix_length > sizeof(helper) - sizeof(file))
        return response_error("503 Service Unavailable", "Wi-Fi uplink helper is unavailable.");
    memcpy(helper, binary, prefix_length);
    memcpy(helper + prefix_length, file, sizeof(file));
    if (access(helper, X_OK) != 0)
        return response_error("503 Service Unavailable", "Wi-Fi uplink helper is unavailable.");

    char input[112];
    if (connect)
        snprintf(input, sizeof(input), "%s\n%s\n%s\n%s\n", values[FIELD_CHANNEL], values[FIELD_VALUE],
                 values[FIELD_ARG1], values[FIELD_ARG1 + 1]);
    const char *args[] = { helper, action, NULL };
    char output[RESPONSE_LIMIT + 1];
    size_t length = 0;
    int status = capture_cli(args, connect ? input : NULL, output, &length, NULL, NULL, NULL);
    if (status != 0 || !json_object_complete(output, length))
        return response_error("503 Service Unavailable", "The Wi-Fi uplink request failed or the helper is busy.");
    response_headers(connect ? "202 Accepted" : "200 OK");
    fputs("\r\n", stdout);
    fwrite(output, 1, length, stdout);
    return 0;
}

static bool legacy_meter_path(const char *socket_path, int error)
{
    if (error == EOPNOTSUPP)
        return true;
    if (error != ENOENT && error != ECONNREFUSED)
        return false;
    struct dsp_cache cache;
    return load_dsp_cache(socket_path, &cache) != 0 && errno == ENOENT;
}

static int respond_live_sample(const char *meter_socket, bool with_settings, unsigned mask)
{
    char output[RESPONSE_LIMIT + 1];
    size_t length = 0;
    enum meter_result result = with_settings
        ? read_status_service(meter_socket, output, sizeof(output), &length)
        : read_meter_service(meter_socket, output, sizeof(output), &length);
    if (with_settings && result == METER_UNAVAILABLE) {
        // An older meters-only daemon reports the combined request as unavailable.
        int error = errno == EIO ? ENOENT : errno;
        if (legacy_meter_path(meter_socket, error))
            return -1;
    }
    if (result == METER_BUSY)
        return response_error("503 Service Unavailable", "The level meter service is busy.");
    if (result == METER_UNAVAILABLE && errno == ETIMEDOUT)
        return response_error("503 Service Unavailable", "The level meter service timed out.");
    if (result != METER_OK || length > RESPONSE_LIMIT || !json_object_complete(output, length))
        return response_error("503 Service Unavailable", "The level meter service is unavailable.");

    return respond_status_json(output, length, mask);
}

static bool local_dsp_operation(const char *operation, bool usb)
{
    return strcmp(operation, "live-meters") == 0 ||
           (!usb && (strcmp(operation, "cached-status") == 0 || strcmp(operation, "refresh-status") == 0));
}

static int load_web_dsp_cache(const char *socket_path, struct dsp_cache *cache)
{
    // Read the pending flag first. It is cleared after the refreshed snapshot is published.
    int pending = dsp_refresh_pending(socket_path);
    if (pending < 0 || load_dsp_cache(socket_path, cache) != 0)
        return -1;
    if (cache->state != DSP_CACHE_OFFLINE && !dsp_broker_running(socket_path))
        cache->state = DSP_CACHE_OFFLINE;
    else if (cache->state == DSP_CACHE_READY && pending)
        cache->state = DSP_CACHE_SYNCING;
    return 0;
}

static int respond_cached_status(const char *socket_path, unsigned mask)
{
    struct dsp_cache cache = { .state = DSP_CACHE_SYNCING };
    if (load_web_dsp_cache(socket_path, &cache) != 0 && errno != ENOENT)
        cache = (struct dsp_cache){ .state = DSP_CACHE_OFFLINE };
    char json[RESPONSE_LIMIT + 1];
    FILE *output = fmemopen(json, sizeof(json), "w");
    if (!output)
        return response_error("503 Service Unavailable", "The DSP status is unavailable.");
    int status = write_cached_status_json(output, &cache);
    long length = ftell(output);
    int closed = fclose(output);
    if (status != 0 || closed == EOF || length <= 0 || length > RESPONSE_LIMIT ||
        !json_object_complete(json, (size_t)length))
        return response_error("503 Service Unavailable", "The DSP status is unavailable.");
    return respond_status_json(json, (size_t)length, mask);
}

static int respond_local_dsp(const char *socket_path, const char *operation, unsigned mask)
{
    if (strcmp(operation, "live-meters") == 0)
        return respond_live_sample(socket_path, false, mask);
    if (strcmp(operation, "cached-status") == 0)
        return respond_cached_status(socket_path, mask);
    if (request_dsp_refresh(socket_path) != 0)
        return response_error("503 Service Unavailable", "Could not request an update from the DSP.");
    response_headers("202 Accepted");
    fputs("\r\n{\"ok\":true}\n", stdout);
    return 0;
}

static bool preset_directory_complete(const struct dsp_preset_directory *presets)
{
    return presets->slots == PRESET_ALL_SLOTS && presets->active_plus_one && presets->availability_known;
}

static int respond_cached_presets(const struct dsp_cache *cache, bool text)
{
    char active[PRESET_NAME_SIZE + 1];
    decode_name(active, cache->config + ACTIVE_PRESET_NAME_OFFSET, PRESET_NAME_SIZE);
    if (!text) {
        response_headers("200 OK");
        fputs("\r\n", stdout);
        write_preset_directory(stdout, supported_firmware, active, &cache->presets, true);
        return 0;
    }

    char report[PRESET_COUNT * (PRESET_NAME_SIZE + 5) + 64];
    FILE *out = fmemopen(report, sizeof(report), "w");
    if (!out)
        return response_error("503 Service Unavailable", "The preset directory is unavailable.");
    write_preset_directory(out, supported_firmware, active, &cache->presets, false);
    long length = ftell(out);
    if (fclose(out) == EOF || length <= 0 || (size_t)length >= sizeof(report))
        return response_error("503 Service Unavailable", "The preset directory is unavailable.");
    response_headers("200 OK");
    fputs("\r\n", stdout);
    print_text_response(report, (size_t)length);
    return 0;
}

static int run_service_request(const char *binary, const char *address, const char *port,
                               const char *lock_path, const char *meter_socket, const char *usb_device,
                               bool write, bool upload, bool usb_preset_writes, bool scoped_volume,
                               unsigned read_mask, const char *upload_file, const struct surface_control_scope *control,
                               unsigned fields, const char *const values[]);

static int run_link_edit_request(const char *binary, const char *address, const char *port,
                                 const char *lock_path, const char *meter_socket, bool write,
                                 unsigned fields, const char *const values[])
{
    const char *operation = values[FIELD_OP];
    bool preview = strcmp(operation, "link-edit-preview") == 0;
    bool apply = strcmp(operation, "link-edit-apply") == 0;
    if (write != (preview || apply))
        return response_error("405 Method Not Allowed", "Invalid method for this link edit request.");
    if (fields != (preview ? CHANNEL_WRITE_FIELDS : apply ? HAS_OP | HAS_VALUE | HAS_ARG1 : HAS_OP) ||
        (apply && strcmp(values[FIELD_ARG1], "1") != 0))
        return response_error("400 Bad Request", "Invalid link edit request or missing confirmation.");

    struct sockaddr_in destination = { .sin_family = AF_INET };
    if (address) {
        unsigned numeric_port;
        if (inet_pton(AF_INET, address, &destination.sin_addr) != 1 ||
            !parse_integer(port, "DSP port", 1, UINT16_MAX, &numeric_port))
            return response_error("503 Service Unavailable", "Invalid DSP configuration.");
        destination.sin_port = htons((uint16_t)numeric_port);
    }

    int priority = -1;
    if (meter_socket) {
        priority = lock_meter_priority(lock_path);
        if (priority < 0)
            return response_error("503 Service Unavailable", "The DSP is currently unavailable.");
        struct sockaddr_in configured;
        if (prepare_direct_link_session(meter_socket, &configured) < 0) {
            int error = errno;
            close(priority);
            if (error == EOPNOTSUPP)
                return response_error("409 Conflict", link_edit_firmware_error);
            return response_error("503 Service Unavailable", "The DSP is currently unavailable.");
        }
        if (address && (destination.sin_addr.s_addr != configured.sin_addr.s_addr ||
                        destination.sin_port != configured.sin_port)) {
            close(priority);
            return response_error("503 Service Unavailable", "Invalid DSP configuration.");
        }
        destination = configured;
    }

    int lock = lock_file(lock_path, 0);
    if (lock < 0) {
        if (priority >= 0)
            close(priority);
        return response_error("503 Service Unavailable", "The DSP is currently unavailable.");
    }

    char numeric_address[INET_ADDRSTRLEN], numeric_port[6];
    snprintf(numeric_port, sizeof(numeric_port), "%u", (unsigned)ntohs(destination.sin_port));
    const char *args[7] = {binary, "--link-edit-capabilities"};
    size_t next = 2;
    if (preview || apply) {
        args[1] = preview ? "--link-edit-preview" : "--link-edit-apply";
        args[next++] = values[FIELD_VALUE];
        args[next++] = preview ? values[FIELD_CHANNEL] : "--confirm";
    }
    args[next++] = inet_ntop(AF_INET, &destination.sin_addr, numeric_address, sizeof(numeric_address));
    args[next++] = numeric_port;
    char output[RESPONSE_LIMIT + 1];
    size_t length = 0;
    int status = args[next - 2] ? capture_cli(args, NULL, output, &length, NULL, NULL, NULL) : 1;
    close(lock);
    if (priority >= 0)
        close(priority);

    switch (status) {
    case 2:
        return response_error("400 Bad Request", "Invalid link operation, channels or saved plan.");
    case LINK_EDIT_UNSUPPORTED:
        return response_error("409 Conflict", link_edit_firmware_error);
    case LINK_EDIT_CONFLICT:
        return response_error("409 Conflict", preview ?
                              "Choose independent channels from one bank to create a group or one linked member to dissolve it." :
                              link_edit_conflict_error);
    case LINK_EDIT_TAP_LIMIT:
        return response_error("409 Conflict", link_edit_tap_error);
    case LINK_EDIT_INTERRUPTED:
        return response_error("502 Bad Gateway", link_edit_interrupted_error);
    case 0:
        if (json_object_complete(output, length)) {
            response_headers("200 OK");
            fputs("\r\n", stdout);
            fwrite(output, 1, length, stdout);
            return 0;
        }
        break;
    }
    return response_error("502 Bad Gateway", "Could not read the DSP channel links and active preset.");
}

int run_web_cgi(const char *binary, const char *address, const char *port,
                const char *origin, const char *lock_path, const char *meter_socket,
                const char *usb_device)
{
    bool usb = usb_device != NULL;
    bool scoped = getenv("DSP408_DEVICE_SCOPE") != NULL;
    const char *method = getenv("REQUEST_METHOD");
    const char *query = getenv("QUERY_STRING");
    const char *path = getenv("PATH_INFO");
    const char *path_operation = NULL;
    static const char surface_prefix[] = "/v1/surfaces/";
    bool surface_path = path && !strncmp(path, surface_prefix, sizeof(surface_prefix) - 1);
    char route[256];
    bool versioned = path && strcmp(path, "/v1") == 0;
    if (path && *path && !versioned && !surface_path) {
        if (strncmp(path, "/v1/", 4) != 0 || !operation_token(path + 4))
            return response_error("404 Not Found", "Unknown API path.");
        path_operation = path + 4;
    }
    if (!query)
        query = "";

    char form[FORM_LIMIT + 1];
    bool write = method && strcmp(method, "POST") == 0;
    bool usb_preset_writes = usb && *origin != '\0';
    bool limited = false, volume = false, surface = false;
    unsigned read_mask = 0;
    struct dsp_account account;
    const char *base = getenv("DSP408_ACCOUNT_BASE");
    struct surface_control_scope control = { 0 };
    if (surface_path && (!scoped || !base))
        return response_error("403 Forbidden", "This route requires a surface account.");
    if (base) {
        const char *runtime = getenv("DSP408_ACCOUNT_RUNTIME");
        const char *cookie = getenv("HTTP_COOKIE");
        if (!runtime || !dsp_account_session(base, runtime, cookie, &account))
            return response_error("401 Unauthorized", "Sign in to continue.");
        if (surface_path && account.role != DSP_ROLE_SURFACE)
            return response_error("403 Forbidden", "This route requires a surface account.");
        if (account.role == DSP_ROLE_SURFACE) {
            control = (struct surface_control_scope){ .base = base, .runtime = runtime, .cookie = cookie,
                .id = getenv("HTTP_X_DSP408_SURFACE"), .revision = getenv("HTTP_X_DSP408_SURFACE_REVISION"),
                .widget = getenv("HTTP_X_DSP408_SURFACE_WIDGET") };
            if (surface_path) {
                /* uhttpd omits custom surface headers. Both transports use the
                 * same grant checks, and a request must use only one of them. */
                if (control.id || control.revision || control.widget)
                    return response_error("403 Forbidden", "Ambiguous control surface.");
                const char *suffix = path + sizeof(surface_prefix) - 1;
                size_t length = strnlen(suffix, sizeof(route));
                if (length == sizeof(route))
                    return response_error("404 Not Found", "Unknown API path.");
                memcpy(route, suffix, length + 1);
                char *next = route;
                control.id = strsep(&next, "/");
                control.revision = strsep(&next, "/");
                control.widget = write ? strsep(&next, "/") : NULL;
                if (!next || !operation_token(next) || (write && !*control.widget))
                    return response_error("404 Not Found", "Unknown API path.");
                path_operation = next;
            }
            if (!scoped || !control.id || !control.revision ||
                !dsp_surface_scope(base, runtime, cookie, control.id, control.revision, &account))
                return response_error("403 Forbidden", "This control surface is outside your account permissions.");
            surface = true;
        }
        if (account.role != DSP_ROLE_ADMIN) {
            const char *target = getenv("DSP408_ACCOUNT_DEVICE");
            if (!scoped || !target || strcmp(account.device, target))
                return response_error("403 Forbidden", "This DSP is outside the assigned area.");
            if (account.role == DSP_ROLE_TECH) {
                if (strcmp(account.channels, "*"))
                    return response_error("403 Forbidden", "Technical access requires a whole DSP area.");
            } else if (surface) {
                limited = true;
                read_mask = account_channel_mask(account.channels);
                bool settings_available = !usb && meter_socket;
                bool allowed = write ? settings_available && control.widget && path_operation &&
                                       mapping_mode(find_write(path_operation)) :
                                       account_read_operation(path_operation) ||
                                       (settings_available && surface_settings_operation(path_operation, account.function));
                if (!read_mask || !allowed)
                    return response_error("403 Forbidden", "This action is outside the assigned control surface.");
            } else {
                limited = true;
                volume = account.role == DSP_ROLE_VOLUME && !usb && meter_socket;
                read_mask = account_channel_mask(account.channels);
                if (!read_mask || (write ? !volume || !path_operation || strcmp(path_operation, "gain") :
                                   !versioned && !account_read_operation(path_operation)))
                    return response_error("403 Forbidden", "This action is outside the assigned role.");
            }
        }
    }
    if (usb && write && (!usb_preset_writes || (path_operation && !preset_write_operation(path_operation))))
        return response_error("403 Forbidden", "USB writes are limited to supported preset operations.");
    const char *wlan = wlan_action(path_operation);
    if ((usb || scoped) && wlan)
        return response_error("404 Not Found", "Unknown API operation.");
    if (wlan && *origin == '\0')
        return response_error("403 Forbidden", "Sign in over HTTPS to use Wi-Fi uplink settings.");
    bool upload = write && (path_operation ? strcmp(path_operation, "fir-upload") == 0 : *query != '\0');
    if (write) {
        const char *request_origin = getenv("HTTP_ORIGIN");
        if (*origin == '\0' || !request_origin || strcmp(request_origin, origin) != 0)
            return response_error("403 Forbidden", "Request origin not allowed.");
    } else if (!method || strcmp(method, "GET") != 0) {
        return method_not_allowed(usb && !usb_preset_writes);
    } else if (versioned && *query == '\0') {
        if (limited)
            return respond_account_index(volume, meter_socket != NULL, usb);
        return respond_api_index(*origin != '\0', meter_socket != NULL, usb, scoped);
    }
    if (path_operation && !write && !wlan && !link_edit_operation(path_operation) && !find_read(path_operation) &&
        !(meter_socket && local_dsp_operation(path_operation, usb)))
        return response_error("404 Not Found", "Unknown API operation.");
    if (write && !upload) {
        if (*query != '\0' || !read_post_form(form))
            return response_error("400 Bad Request", "Invalid request.");
    } else {
        size_t length = strnlen(query, FORM_LIMIT + 1);
        if (length > FORM_LIMIT)
            return response_error("400 Bad Request", "Invalid request.");
        memcpy(form, query, length + 1);
    }

    const char *values[FIELD_COUNT] = { 0 };
    unsigned fields = parse_form(form, path_operation, values);
    if (!fields)
        return response_error("400 Bad Request", "Invalid request.");
    if (surface && (write || !strcmp(values[FIELD_OP], "peq-json"))) {
        const char *name = values[FIELD_CHANNEL];
        unsigned channel = name ? find_channel(name, strlen(name)) : CHANNEL_COUNT;
        if (channel >= CHANNEL_COUNT || strcmp(name, channels[channel]) || !(read_mask & (1u << channel)))
            return response_error("403 Forbidden", "This action is outside the assigned control surface.");
        if (write && ((fields & (HAS_FADER_GUARD | HAS_SETTINGS_VERSION)) != (HAS_FADER_GUARD | HAS_SETTINGS_VERSION) ||
                      strcmp(values[FIELD_FADER_GUARD], "1")))
            return response_error("403 Forbidden", "This action is outside the assigned control surface.");
    } else if (limited && write) {
        const char *name = values[FIELD_CHANNEL];
        unsigned channel = name ? find_channel(name, strlen(name)) : CHANNEL_COUNT;
        unsigned target;
        double requested;
        const char *value = values[FIELD_VALUE];
        if (channel < OUT_1 || channel >= CHANNEL_COUNT || strcmp(name, channels[channel]) ||
            !(read_mask & (1u << channel)) || !value || !parse_decimal(value, &requested) ||
            !parse_gain_raw(value, &target))
            return response_error("403 Forbidden", "The output or gain is outside the assigned area.");
        double actual = gain_db(target);
        if (requested < account.min_gain || requested > account.max_gain ||
            actual < account.min_gain || actual > account.max_gain)
            return response_error("403 Forbidden", "The gain is outside the limits for this area.");
    }
    if (usb && write && (upload || !preset_write_operation(values[FIELD_OP])))
        return response_error("403 Forbidden", "USB writes are limited to supported preset operations.");
    if (wlan)
        return respond_wlan(binary, wlan, write, fields, values);
    if (link_edit_operation(values[FIELD_OP])) {
        if (usb || *origin == '\0')
            return response_error("404 Not Found", "Unknown API operation.");
        return run_link_edit_request(binary, address, port, lock_path, meter_socket, write, fields, values);
    }

    /* Whole-area accounts historically receive the device preset name in status.
     * Direct function grants expose only their channel rows, even when all are selected. */
    if (!write && account_read_operation(values[FIELD_OP]) && read_mask == (1u << CHANNEL_COUNT) - 1 &&
        !(surface && account.function))
        read_mask = 0;
    return run_service_request(binary, address, port, lock_path, meter_socket, usb_device,
                               write, upload, usb_preset_writes, volume && write, read_mask, NULL,
                               surface && write ? &control : NULL, fields, values);
}

static int run_service_request(const char *binary, const char *address, const char *port,
                               const char *lock_path, const char *meter_socket, const char *usb_device,
                               bool write, bool upload, bool usb_preset_writes, bool scoped_volume,
                               unsigned read_mask, const char *upload_file, const struct surface_control_scope *control,
                               unsigned fields, const char *const values[])
{
    bool usb = usb_device != NULL;
    bool broker_only = !usb && address == NULL;
    const char *args[FIELD_COUNT + 4] = { binary };
    size_t next_arg = 2;
    struct fir_import fir_upload;
    unsigned fir_channel = CHANNEL_COUNT;
    bool local = false, text = false, readback = false, preset_directory = false;
    bool include_settings_version = false;
    struct dsp_cache cache;
    const uint8_t *cached_config = NULL;
    const char *settings_version = values[FIELD_SETTINGS_VERSION];
    bool fader_guard = (fields & HAS_FADER_GUARD) != 0;
    struct mapping_target mapping;
    const char *leaf = values[FIELD_FADER_TARGET] ? values[FIELD_FADER_TARGET] : values[FIELD_OP];
    double requested = 0, normalized = 0;
    bool recall = write && strcmp(values[FIELD_OP], "preset-recall") == 0;
    bool store = write && strcmp(values[FIELD_OP], "preset-store") == 0;
    bool tone_source = write && strcmp(values[FIELD_OP], "test-tone-source") == 0;
    bool tone_sine = write && strcmp(values[FIELD_OP], "test-tone-sine") == 0;
    bool tone = tone_source || tone_sine || (!write && strcmp(values[FIELD_OP], "test-tone") == 0);
    bool links = !write && strcmp(values[FIELD_OP], "links-json") == 0;
    bool scoped_settings = !write && read_mask && surface_settings_operation(values[FIELD_OP], NULL);
    bool direct_session = tone || links;
    if (tone && broker_only)
        return response_error("404 Not Found", "Test tone requires a direct LAN connection.");
    if (upload) {
        if ((fields & ~HAS_SETTINGS_VERSION) != CHANNEL_WRITE_FIELDS || strcmp(values[FIELD_OP], "fir-upload") != 0)
            return response_error("400 Bad Request", "Invalid FIR upload.");
        const char *target = values[FIELD_CHANNEL];
        fir_channel = find_channel(target, strlen(target));
        if (!fir_import_supported(fir_channel) || strcmp(target, channels[fir_channel]) != 0)
            return response_error("400 Bad Request", "Invalid FIR channel.");
        bool valid = upload_file ? parse_fir_import(&fir_upload, values[FIELD_VALUE], upload_file, 0)
                                 : read_fir_post(&fir_upload, values[FIELD_VALUE]);
        if (!valid)
            return response_error("400 Bad Request", "Invalid filter name or coefficient file.");
    } else if (recall || store) {
        bool guarded_recall = recall && (fields & HAS_ARG1);
        bool guarded_store = usb && store && (fields & HAS_OCCUPIED);
        unsigned required = store ? PRESET_STORE_FIELDS : PRESET_RECALL_FIELDS;
        if (guarded_recall)
            required |= HAS_ARG1;
        if (guarded_store)
            required |= HAS_OCCUPIED;
        if ((usb ? fields : fields & ~HAS_SETTINGS_VERSION) != required)
            return response_error("400 Bad Request", "Invalid preset request.");
        args[1] = guarded_store ? "--store-preset-if-state" : store ? "--store-preset" :
                  guarded_recall ? "--recall-preset-if-name" : "--recall-preset";
        args[next_arg++] = values[FIELD_VALUE];
        if (store || guarded_recall)
            args[next_arg++] = values[FIELD_ARG1];
        if (store)
            args[next_arg++] = values[FIELD_ARG1 + 1];
        if (guarded_store)
            args[next_arg++] = values[FIELD_OCCUPIED];
    } else if (tone_source || tone_sine) {
        if (fields != (HAS_OP | HAS_VALUE))
            return response_error("400 Bad Request", "Invalid test-tone request.");
        unsigned value;
        if (tone_source) {
            if (!parse_test_tone_source(values[FIELD_VALUE], &value))
                return response_error("400 Bad Request", "Test-tone source must be analog, pink, white or sine.");
        } else if (!parse_integer(values[FIELD_VALUE], "Test-tone sine selector", 0, TEST_TONE_SINE_SELECTOR_MAX, &value)) {
            return response_error("400 Bad Request", "Test-tone sine selector must be an integer from 0 to 30.");
        }
        args[1] = tone_source ? "--set-test-tone-source-json" : "--set-test-tone-sine-json";
        args[next_arg++] = values[FIELD_VALUE];
        readback = true;
    } else if (write) {
        if ((fields & CHANNEL_WRITE_FIELDS) != CHANNEL_WRITE_FIELDS)
            return response_error("400 Bad Request", "Invalid request.");
        enum mode mode = find_write(values[FIELD_OP]);
        if (mode == IDENTIFY)
            return response_error("404 Not Found", "Unknown API operation.");
        unsigned field_end = FIELD_VALUE + write_operand_counts[mode];
        unsigned operands = write_fields(mode);
        const char *readback_option = setting_readback_option(mode);
        bool form_readback = (fields & HAS_READBACK) != 0;
        if (form_readback) {
            if (!readback_option || strcmp(values[FIELD_READBACK], "1") != 0)
                return response_error("400 Bad Request", "Invalid readback request.");
            operands |= HAS_READBACK;
        }
        if (accepts_settings_version(mode))
            operands |= fields & HAS_SETTINGS_VERSION;
        if (fader_guard) {
            if (!meter_socket || usb || !mapping_mode(mode) || !settings_version ||
                strcmp(values[FIELD_FADER_GUARD], "1") != 0)
                return response_error("400 Bad Request", "A Fader write needs a reviewed DSP settings snapshot.");
            operands |= HAS_FADER_GUARD | (fields & HAS_FADER_TARGET);
        }
        if (fields != operands)
            return response_error("400 Bad Request", "Invalid request.");

        const char *target = values[FIELD_CHANNEL];
        unsigned channel = find_channel(target, strlen(target));
        bool valid_channel = mode == SET_CROSSOVER ? crossover_write_channel(channel) : setting_supports_channel(mode, channel);
        if (!valid_channel || strcmp(target, channels[channel]) != 0)
            return response_error("400 Bad Request", "Invalid channel or value.");
        if (fader_guard && (!mapping_target(leaf, channel, &mapping) || mapping.field->mode != mode ||
            !mapped_value(&mapping, channel, values, &requested, &normalized)))
            return response_error(control ? "403 Forbidden" : "400 Bad Request", "Invalid surface mapping target or value.");
        const char *requested_readback = broker_only ? NULL : getenv("HTTP_X_DSP408_READBACK");
        readback = readback_option &&
                   (form_readback || fader_guard || (requested_readback && strcmp(requested_readback, "1") == 0));
        args[1] = readback ? readback_option : settings[mode].option;
        args[next_arg++] = channels[channel];
        for (unsigned field = FIELD_VALUE; field < field_end; field++)
            args[next_arg++] = values[field];
    } else if (meter_socket && local_dsp_operation(values[FIELD_OP], usb)) {
        if (fields != HAS_OP)
            return response_error("400 Bad Request", "Invalid request.");
        return respond_local_dsp(meter_socket, values[FIELD_OP], read_mask);
    } else {
        const struct read_operation *read = find_read(values[FIELD_OP]);
        if (!read || !read_available_on_transport(read, usb))
            return response_error("404 Not Found", "Unknown API operation.");
        if (fields != (HAS_OP | read->operands))
            return response_error("400 Bad Request", "Invalid request.");
        local = (read->response & LOCAL_JSON) != 0;
        if (usb)
            local = false;
        text = (read->response & TEXT) != 0;
        preset_directory = (read->response & CACHED_PRESETS) != 0;
        if (!usb && meter_socket && (read->response & STATUS_WITH_METERS)) {
            int response = respond_live_sample(meter_socket, true, read_mask);
            if (response >= 0)
                return response;
            if (broker_only)
                return response_error("503 Service Unavailable", "The DSP status is unavailable.");
            direct_session = true;
        }
        if (!usb && meter_socket && (read->response & (CACHED_JSON | CACHED_PRESETS))) {
            if (load_web_dsp_cache(meter_socket, &cache) == 0) {
                if (cache.state != DSP_CACHE_READY)
                    return response_error("503 Service Unavailable", "The DSP is not ready. Waiting for synchronization.");
                if (preset_directory) {
                    if (preset_directory_complete(&cache.presets))
                        return respond_cached_presets(&cache, text);
                } else {
                    cached_config = cache.config;
                    include_settings_version = (read->response & VERSIONED_CACHED_JSON) == VERSIONED_CACHED_JSON;
                }
            } else if (scoped_settings || broker_only || errno != ENOENT) {
                return response_error("503 Service Unavailable", "The DSP status is unavailable.");
            }
        }
        args[1] = usb && !usb_preset_writes && (read->response & LOCAL_JSON) != 0 ?
                  "--capabilities-read-only" : read->option;
        if (read->operands & HAS_CHANNEL)
            args[next_arg++] = values[FIELD_CHANNEL];
        if (read->operands & HAS_VALUE)
            args[next_arg++] = values[FIELD_VALUE];
    }

    if (settings_version) {
        size_t length = strlen(settings_version);
        if (length == 0 || length > 19 || settings_version[0] == '0' ||
            strspn(settings_version, "0123456789") != length)
            return response_error("400 Bad Request", "Invalid settings version.");
        if (!meter_socket)
            return response_error("503 Service Unavailable", "The DSP settings snapshot is unavailable.");
    }

    int lock = -1, priority = -1;
    struct dsp_loan loan;
    bool borrowed = false;
    struct sockaddr_in destination = { .sin_family = AF_INET };
    if (usb) {
        args[next_arg++] = "--usb-device";
        args[next_arg] = usb_device;
    } else if (!local && !broker_only) {
        unsigned numeric_port;
        if (inet_pton(AF_INET, address, &destination.sin_addr) != 1 ||
            !parse_integer(port, "DSP port", 1, UINT16_MAX, &numeric_port))
            return response_error("503 Service Unavailable", "Invalid DSP configuration.");
        destination.sin_port = htons((uint16_t)numeric_port);
        args[next_arg++] = address;
        args[next_arg] = port;
    }
    if (!local && !cached_config) {
        if (meter_socket) {
            priority = lock_meter_priority(lock_path);
            if (priority < 0)
                return response_error("503 Service Unavailable", "The DSP is currently unavailable.");
            if (!usb && !direct_session) {
                // The nonblocking check keeps requests responsive while the broker is synchronizing.
                close(priority);
                priority = -1;
                borrowed = borrow_dsp_session(meter_socket, &loan) == 0;
                if (!borrowed && (scoped_volume || broker_only || settings_version || !legacy_meter_path(meter_socket, errno)))
                    return response_error("503 Service Unavailable", "The DSP is not ready. Waiting for synchronization.");
            }
            bool crossover_write = write && strcmp(values[FIELD_OP], "crossover") == 0;
            if (borrowed && (settings_version || crossover_write || scoped_volume)) {
                if (load_dsp_cache(meter_socket, &cache) != 0 || cache.state != DSP_CACHE_READY) {
                    finish_dsp_session(&loan, true, NULL, false);
                    return response_error("503 Service Unavailable", "The DSP settings snapshot is unavailable.");
                }
                char current[21];
                snprintf(current, sizeof(current), "%" PRId64, cache.recorded_at_ms);
                if (settings_version && strcmp(settings_version, current) != 0) {
                    finish_dsp_session(&loan, true, NULL, false);
                    return response_error("409 Conflict", "DSP settings changed. Review the current values before applying again.");
                }
                if (control && (!dsp_surface_write_allowed(control->base, control->runtime, control->cookie,
                        control->id, control->revision, control->widget, leaf, values[FIELD_CHANNEL], requested) ||
                    (requested != normalized && !dsp_surface_write_allowed(control->base, control->runtime,
                        control->cookie, control->id, control->revision, control->widget, leaf,
                        values[FIELD_CHANNEL], normalized)))) {
                    finish_dsp_session(&loan, true, NULL, false);
                    return response_error("403 Forbidden", "This action is outside the assigned control surface.");
                }
                if (settings_version || scoped_volume)
                    loan.reviewed = &cache;
                loan.fader_guard = fader_guard ? &mapping : NULL;
                if (crossover_write || scoped_volume) {
                    const char *target = values[FIELD_CHANNEL];
                    if (!cached_output_independent(cache.config, find_channel(target, strlen(target)))) {
                        finish_dsp_session(&loan, true, NULL, false);
                        return response_error("409 Conflict", scoped_volume ?
                                              "This write requires a confirmed independent output." :
                                              "Crossover writes require a confirmed independent channel.");
                    }
                    loan.require_independent_gain = scoped_volume;
                }
            }
            // Another request may have filled the directory while this request was acquiring its loan.
            if (borrowed && preset_directory && load_web_dsp_cache(meter_socket, &cache) == 0 &&
                cache.state == DSP_CACHE_READY && preset_directory_complete(&cache.presets)) {
                finish_dsp_session(&loan, true, NULL, false);
                return respond_cached_presets(&cache, text);
            }
            if (!borrowed) {
                if (priority < 0)
                    priority = lock_meter_priority(lock_path);
                if (priority < 0)
                    return response_error("503 Service Unavailable", "The DSP is currently unavailable.");
                if (pause_meter_service(meter_socket) < 0) {
                    const char *error = errno == ETIMEDOUT ? "Timed out while pausing the level meter service."
                                                          : "Could not pause the level meter service.";
                    close(priority);
                    return response_error("503 Service Unavailable", error);
                }
            }
        }
        if (!borrowed) {
            // The child inherits the locks while it uses its own DSP session.
            lock = usb ? lock_file(lock_path, 0) : open(lock_path, O_CREAT | O_WRONLY | O_NOFOLLOW, 0600);
            if (lock < 0 || (!usb && flock(lock, LOCK_EX | LOCK_NB) < 0)) {
                if (lock >= 0)
                    close(lock);
                if (priority >= 0)
                    close(priority);
                return response_error("503 Service Unavailable", "The DSP is currently unavailable.");
            }
        }
    }

    char output[RESPONSE_LIMIT + 1];
    size_t length = 0;
    struct dsp_capture *capture = NULL;
    if (borrowed && (write || preset_directory)) {
        capture = mmap(NULL, sizeof(*capture), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
        if (capture == MAP_FAILED) {
            finish_dsp_session(&loan, true, NULL, false);
            return response_error("503 Service Unavailable", "Could not prepare the DSP write.");
        }
    }
    int status;
    if (upload && borrowed) {
        struct session session = { .fd = loan.fd, .loan = &loan, .capture = capture };
        status = write_fir_import(&session, fir_channel, &fir_upload);
    } else if (upload) {
        status = run_fir_import(&destination, fir_channel, &fir_upload);
    } else {
        status = capture_cli(args, NULL, output, &length, borrowed ? &loan : NULL, capture, cached_config);
    }
    if (borrowed) {
        bool preset_conflict = (store || recall) &&
                               (status == PRESET_SLOT_CHANGED || status == PRESET_OCCUPANCY_CHANGED);
        bool link_conflict = write && (status == CROSSOVER_CHANNEL_LINKED || status == COMPACT_CHANNEL_LINKED);
        bool peq_observed = write && (status == PEQ_BAND_CHANGED || status == PEQ_SETTINGS_UNSUPPORTED);
        bool fader_observed = fader_guard && status == FADER_CONTEXT_CHANGED;
        bool matrix_observed = write && (status == MATRIX_ROW_CHANGED ||
                                         (status == MATRIX_SETTINGS_UNSUPPORTED && !loan.reviewed));
        bool healthy = status == 0 || status == 2 || preset_conflict || link_conflict || peq_observed || matrix_observed || fader_observed ||
                       status == MATRIX_SETTINGS_UNSUPPORTED || status == CROSSOVER_SETTINGS_UNSUPPORTED ||
                       (!write && (status == FIR_COEFFICIENTS_UNAVAILABLE || status == DSP_SYSTEM_INFO_UNAVAILABLE));
        const struct dsp_capture *verified = status == 0 || preset_conflict || link_conflict || peq_observed || matrix_observed || fader_observed ? capture : NULL;
        if (finish_dsp_session(&loan, healthy, verified, recall && status == 0) != 0 &&
            (status == 0 || verified))
            status = 1;
    }
    if (capture)
        munmap(capture, sizeof(*capture));
    if (lock >= 0)
        close(lock);
    if (priority >= 0)
        close(priority);
    if ((store || recall) && status == PRESET_CONTEXT_CHANGED)
        return response_error("409 Conflict", "The active preset changed. Review the current settings and preset list.");
    if ((store || recall) && status == PRESET_OCCUPANCY_CHANGED)
        return response_error("409 Conflict", "Preset slot availability changed or the slot is empty. Review the preset list.");
    if ((store || recall) && status == PRESET_SLOT_CHANGED)
        return response_error("409 Conflict", "The name in the preset slot has changed. Reload the preset list.");
    if ((recall || store) && status != 0)
        return status == 2 ? response_error("400 Bad Request", "Invalid preset slot or name.") :
               response_error("502 Bad Gateway", "Could not verify the preset operation. Reload the channel status and preset list.");
    if (upload && status != 0)
        return response_error("502 Bad Gateway", "Could not fully verify the FIR import.");
    if (write && status == PEQ_BAND_CHANGED)
        return response_error("409 Conflict", "The EQ band changed on the DSP. Review its current settings.");
    if (write && status == PEQ_SETTINGS_UNSUPPORTED)
        return response_error("409 Conflict", "The selected EQ band contains unsupported settings.");
    if (write && status == MATRIX_ROW_CHANGED)
        return response_error("409 Conflict", "The matrix row changed on the DSP. Review the current routing and gains.");
    if (fader_guard && status == FADER_CONTEXT_CHANGED)
        return response_error("409 Conflict", "DSP settings changed. Review the current values before applying again.");
    if (write && status == MATRIX_SETTINGS_UNSUPPORTED)
        return response_error("409 Conflict", "The DSP reports matrix settings outside the supported range.");
    if (links && status == LINK_READ_UNSUPPORTED)
        return response_error("409 Conflict", link_read_firmware_error);
    if (tone && status == TEST_TONE_UNSUPPORTED)
        return response_error("409 Conflict", write ?
                              "Test-tone writes require DSP204 or DSP206 V0104 or V0104P, "
                              "or DSP408 V0104, on direct LAN." :
                              "Test-tone reads require DSP204 or DSP206 V0104 or V0104P on direct LAN, "
                              "DSP408 V0104 or V0104P on direct LAN or USB, or Mini or Mini Pro V010 on USB.");
    if (tone && status == COMPACT_TONE_SELECTOR_INVALID)
        return response_error("409 Conflict", "Stored test-tone sine selector is outside the supported range.");
    if (status == MINI_LINKS_UNSUPPORTED)
        return response_error("409 Conflict", "Link group reads require 4x4MINI V010 or 4x4MINIPRO V010 over USB.");
    if (tone && write && status == 1)
        return response_error("502 Bad Gateway", "The test-tone setting may have changed. Read the current test tone.");
    if (write && status == COMPACT_DYNAMICS_UNSUPPORTED)
        return response_error("409 Conflict", "The DSP reports dynamics settings outside the supported range.");
    if (write && status == COMPACT_CHANNEL_LINKED)
        return response_error("409 Conflict", "The selected channel must be independent for this write.");
    if (write && status == CROSSOVER_CHANNEL_LINKED)
        return response_error("409 Conflict", "Crossover writes require a confirmed independent channel.");
    if (write && status == CROSSOVER_SETTINGS_UNSUPPORTED)
        return response_error("409 Conflict", "The DSP reports crossover settings outside the supported editor range.");
    if (!write && status == FIR_COEFFICIENTS_UNAVAILABLE)
        return response_error("409 Conflict", "The DSP has no readable FIR coefficients for this channel.");
    if (!write && status == DSP_SYSTEM_INFO_UNAVAILABLE)
        return response_error("502 Bad Gateway", "The DSP system info needed for the export is unavailable.");
    if (status == 2)
        return response_error("400 Bad Request", "Invalid channel or value.");
    if (status != 0 || ((!write || readback) && (text ? length == 0 : !json_object_complete(output, length))))
        return response_error("502 Bad Gateway", "The DSP request failed.");
    if (scoped_settings)
        return respond_surface_settings(output, length, cache.recorded_at_ms, read_mask, values[FIELD_OP]);
    if (!write && read_mask)
        return respond_status_json(output, length, read_mask);

    response_headers("200 OK");
    fputs("\r\n", stdout);
    if (write && !readback)
        puts("{\"ok\":true}");
    else if (text)
        print_text_response(output, length);
    else if (include_settings_version) {
        printf("{\"settings_version\":\"%" PRId64 "\",", cache.recorded_at_ms);
        fwrite(output + 1, 1, length - 1, stdout);
    } else
        fwrite(output, 1, length, stdout);
    return 0;
}

int run_local_control(const char *binary, const char *lock_path, const char *meter_socket,
                      int argc, char *argv[])
{
    const char *command = *argv++;
    argc--;
    if (link_edit_operation(command)) {
        bool preview = strcmp(command, "link-edit-preview") == 0;
        bool apply = strcmp(command, "link-edit-apply") == 0;
        if (argc != (preview || apply ? 2 : 0) || (apply && strcmp(argv[1], "--confirm") != 0))
            return response_error("400 Bad Request", "Invalid link edit operands. See dspctl --help.");
        const char *values[FIELD_COUNT] = { [FIELD_OP] = command };
        if (preview || apply)
            values[FIELD_VALUE] = argv[0];
        if (preview)
            values[FIELD_CHANNEL] = argv[1];
        if (apply)
            values[FIELD_ARG1] = "1";
        return run_link_edit_request(binary, NULL, NULL, lock_path, meter_socket, preview || apply,
                                     preview ? CHANNEL_WRITE_FIELDS : apply ? HAS_OP | HAS_VALUE | HAS_ARG1 : HAS_OP, values);
    }
    const char *operation = command;
    bool write = false;
    if (strcmp(command, "get") == 0) {
        if (argc == 0)
            return response_error("400 Bad Request", "Specify a read operation after get.");
        operation = *argv++;
        argc--;
    } else if (strcmp(command, "status") == 0) {
        operation = "channel-status";
    } else if (strcmp(command, "connection") == 0) {
        operation = "cached-status";
    } else if (strcmp(command, "meters") == 0) {
        operation = "live-meters";
    } else if (strcmp(command, "presets") == 0) {
        operation = "presets-json";
    } else {
        write = true;
    }

    static const char confirm[] = "1";
    const char *values[FIELD_COUNT] = { [FIELD_OP] = operation };
    unsigned fields = HAS_OP;
    const char *upload_file = NULL;
    if (!write) {
        const struct read_operation *read = find_read(operation);
        if (read ? !read_available_on_transport(read, false) : !local_dsp_operation(operation, false))
            return response_error("404 Not Found", "Unknown read operation. See dspctl --help.");
        unsigned operands = read ? read->operands : 0;
        int count = !!(operands & HAS_CHANNEL) + !!(operands & HAS_VALUE);
        if (argc != count)
            return response_error("400 Bad Request", "Invalid number of operands. See dspctl --help.");
        if (operands & HAS_CHANNEL)
            values[FIELD_CHANNEL] = *argv++;
        if (operands & HAS_VALUE)
            values[FIELD_VALUE] = *argv;
        fields |= operands;
    } else if (strcmp(operation, "preset-recall") == 0 || strcmp(operation, "preset-store") == 0) {
        bool store = strcmp(operation, "preset-store") == 0;
        if (store ? argc != 3 : argc < 1 || argc > 2)
            return response_error("400 Bad Request", "Invalid preset operands. See dspctl --help.");
        values[FIELD_VALUE] = argv[0];
        fields = PRESET_RECALL_FIELDS;
        if (argc >= 2) {
            values[FIELD_ARG1] = argv[1];
            fields |= HAS_ARG1;
        }
        if (store) {
            values[FIELD_ARG1 + 1] = argv[2];
            fields = PRESET_STORE_FIELDS;
        }
    } else if (strcmp(operation, "fir-upload") == 0) {
        if (argc != 3)
            return response_error("400 Bad Request", "Specify the FIR channel, name and file or - for stdin.");
        values[FIELD_CHANNEL] = argv[0];
        values[FIELD_VALUE] = argv[1];
        upload_file = argv[2];
        fields = CHANNEL_WRITE_FIELDS;
    } else {
        enum mode mode = find_write(operation);
        if (mode == IDENTIFY)
            return response_error("404 Not Found", "Unknown command. See dspctl --help.");
        if (argc != 1 + write_operand_counts[mode])
            return response_error("400 Bad Request", "Invalid number of operands. See dspctl --help.");
        for (int index = 0; index < argc; index++)
            values[FIELD_CHANNEL + index] = argv[index];
        fields = write_fields(mode);
        if (setting_readback_option(mode)) {
            values[FIELD_READBACK] = confirm;
            fields |= HAS_READBACK;
        }
    }

    if (!dsp_broker_running(meter_socket))
        return response_error("503 Service Unavailable", "The DSP service is unavailable.");
    return run_service_request(binary, NULL, NULL, lock_path, meter_socket, NULL,
                               write, upload_file != NULL, false, false, 0, upload_file, NULL, fields, values);
}
