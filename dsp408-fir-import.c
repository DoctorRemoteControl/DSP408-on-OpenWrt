#include "dsp408.h"

#include <ctype.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

enum {
    FIR_IMPORT_BEGIN = 0x4f, FIR_IMPORT_CHUNK = 0x4e, FIR_IMPORT_NAME = 0x5b,
    FIR_CHUNK_TAPS = 12, FIR_CHUNK_COUNT = (FIR_IMPORT_TAPS + FIR_CHUNK_TAPS - 1) / FIR_CHUNK_TAPS,
    FIR_UPLOAD_TIMEOUT_MS = 15000, FIR_VERIFY_TIMEOUT_MS = 8000
};

static bool read_coefficients(FILE *input, unsigned expected_size, float taps[FIR_IMPORT_TAPS])
{
    unsigned count = 0, bytes = 0;
    char token[64];
    size_t length = 0;
    for (;;) {
        int byte = expected_size && bytes == expected_size ? EOF : fgetc(input);
        if (byte != EOF && ++bytes > FIR_IMPORT_FILE_LIMIT)
            return false;
        if (byte != EOF && !isspace(byte) && byte != ',' && byte != ';') {
            if (length == sizeof(token) - 1 || byte == 0)
                return false;
            token[length++] = (char)byte;
            continue;
        }
        if (length > 0) {
            token[length] = '\0';
            char *end;
            float value = strtof(token, &end);
            if (count == FIR_IMPORT_TAPS || end == token || *end != '\0' || !isfinite(value) ||
                strspn(token, "0123456789.eE+-") != length)
                return false;
            taps[count++] = value;
            length = 0;
        }
        if (byte == EOF)
            return !ferror(input) && count == FIR_IMPORT_TAPS && (!expected_size || bytes == expected_size);
    }
}

bool parse_fir_import(struct fir_import *import, const char *name, const char *path, unsigned expected_size)
{
    size_t length = strlen(name);
    if (length > FIR_FILE_NAME_SIZE || strspn(name, " ") == length) {
        fputs("FIR name must contain 1 to 8 printable ASCII characters.\n", stderr);
        return false;
    }
    for (size_t i = 0; i < length; i++) {
        if (!printable_ascii((uint8_t)name[i])) {
            fputs("FIR name must contain 1 to 8 printable ASCII characters.\n", stderr);
            return false;
        }
    }
    memset(import->name, ' ', sizeof(import->name));
    memcpy(import->name, name, length);

    bool from_stdin = strcmp(path, "-") == 0;
    FILE *input = from_stdin ? stdin : fopen(path, "rb");
    if (!input) {
        perror("FIR file");
        return false;
    }
    bool valid = read_coefficients(input, expected_size, import->coefficients);
    if (!from_stdin)
        fclose(input);
    if (!valid)
        fprintf(stderr, "The FIR file must contain exactly %u finite float32 coefficients (up to %u bytes).\n",
                FIR_IMPORT_TAPS, FIR_IMPORT_FILE_LIMIT);
    return valid;
}

static bool upload_step(struct session *session, const uint8_t *body, uint8_t size)
{
    const char *error = discard_pending_responses(session);
    if (error == NULL)
        error = exchange(session, body, size, WRITE_ACK);
    if (error == NULL && session->response[4] == 1)
        return true;
    fprintf(stderr, "%s FIR import 0x%02X: %s. Read the filter state again.\n", channels[body[1]],
            (unsigned)body[0], error ? error : "unexpected DSP ACK length");
    return false;
}

static size_t name_length(const uint8_t name[FIR_FILE_NAME_SIZE])
{
    size_t size = FIR_FILE_NAME_SIZE;
    while (size > 0 && (name[size - 1] == 0 || name[size - 1] == ' '))
        size--;
    return size;
}

static const char *query_fir_file_name(struct session *session, unsigned channel, uint8_t name[FIR_FILE_NAME_SIZE])
{
    return query_record(session, FIR_NAME_TABLE_OFFSET + FIR_FILE_NAME_SIZE * channel, name, FIR_FILE_NAME_SIZE);
}

int read_fir_file(struct session *session, const char *firmware, unsigned channel, bool include_coefficients)
{
    uint8_t raw[FIR_FILE_NAME_SIZE];
    const char *error = query_fir_file_name(session, channel, raw);
    if (error != NULL) {
        fprintf(stderr, "%s FIR filename: %s\n", channels[channel], error);
        return 1;
    }
    float taps[FIR_IMPORT_TAPS];
    if (include_coefficients) {
        int status = query_fir_coefficients(session, channel, taps);
        if (status != 0)
            return status;
    }

    char name[FIR_FILE_NAME_SIZE + 1];
    decode_name(name, raw, sizeof(raw));
    printf("{\"firmware\":\"%s\",\"channel\":\"%s\",\"name\":", firmware, channels[channel]);
    print_json_string(name);
    if (include_coefficients)
        return finish_fir_json(taps, FIR_IMPORT_TAPS);
    puts("}");
    return 0;
}

static bool verify_output_record(struct session *session, unsigned channel)
{
    uint8_t record[FIR_RECORD_SIZE];
    const char *error = query_fir_record(session, channel - OUT_1, record);
    if (error != NULL) {
        fprintf(stderr, "%s FIR import, filter state: %s\n", channels[channel], error);
        return false;
    }
    if (record[0] != FIR_EXTERNAL || read_u16(record + 6) != FIR_IMPORT_TAPS) {
        fprintf(stderr, "%s FIR import: Expected an external filter with %u coefficients.\n",
                channels[channel], FIR_IMPORT_TAPS);
        return false;
    }
    return true;
}

static bool verify_import(struct session *session, unsigned channel, const struct fir_import *import)
{
    float taps[FIR_IMPORT_TAPS];
    if (reset_deadline_with_timeout(session, FIR_VERIFY_TIMEOUT_MS) != 0 ||
        query_fir_coefficients(session, channel, taps) != 0)
        return false;
    for (unsigned tap = 0; tap < FIR_IMPORT_TAPS; tap++) {
        if (memcmp(&taps[tap], &import->coefficients[tap], sizeof taps[tap]) != 0) {
            fprintf(stderr, "%s FIR import: Coefficient %u differs on readback.\n", channels[channel], tap);
            return false;
        }
    }
    if (channel >= OUT_1 && !verify_output_record(session, channel))
        return false;

    uint8_t name[FIR_FILE_NAME_SIZE];
    const char *error = query_fir_file_name(session, channel, name);
    if (error != NULL) {
        fprintf(stderr, "%s FIR import, Name: %s\n", channels[channel], error);
        return false;
    }
    size_t expected_length = name_length(import->name);
    if (name_length(name) != expected_length || memcmp(name, import->name, expected_length) != 0) {
        fprintf(stderr, "%s FIR import: The filter name differs on readback.\n", channels[channel]);
        return false;
    }
    return true;
}

int write_fir_import(struct session *session, unsigned channel, const struct fir_import *import)
{
    const bool input = channel < OUT_1;
    const uint8_t begin[] = { FIR_IMPORT_BEGIN, (uint8_t)channel, 0 };
    if (reset_deadline_with_timeout(session, FIR_UPLOAD_TIMEOUT_MS) != 0 ||
        (input && !upload_step(session, begin, sizeof(begin))))
        return 1;

    // InA and InB start with the short final chunk. Out8 uploads in ascending order.
    for (unsigned index = 0; index < FIR_CHUNK_COUNT; index++) {
        unsigned chunk = input ? FIR_CHUNK_COUNT - 1 - index : index;
        unsigned first = chunk * FIR_CHUNK_TAPS;
        unsigned count = FIR_IMPORT_TAPS - first;
        if (count > FIR_CHUNK_TAPS)
            count = FIR_CHUNK_TAPS;
        uint8_t body[5 + 4 * FIR_CHUNK_TAPS] = { FIR_IMPORT_CHUNK, (uint8_t)channel, (uint8_t)chunk };
        write_u16(body + 3, FIR_IMPORT_TAPS);
        for (unsigned tap = 0; tap < count; tap++) {
            uint32_t bits;
            memcpy(&bits, &import->coefficients[first + tap], sizeof(bits));
            for (unsigned byte = 0; byte < 4; byte++)
                body[5 + 4 * tap + byte] = (uint8_t)(bits >> (24 - 8 * byte));
        }
        if (!upload_step(session, body, (uint8_t)(5 + 4 * count)))
            return 1;
    }

    uint8_t name[2 + FIR_FILE_NAME_SIZE] = { FIR_IMPORT_NAME, (uint8_t)channel };
    memcpy(name + 2, import->name, sizeof(import->name));
    return upload_step(session, name, sizeof(name)) && verify_import(session, channel, import) ? 0 : 1;
}

bool fir_import_supported(unsigned channel)
{
    return channel == IN_A || channel == IN_B || channel == OUT_8;
}

int run_fir_import(const struct sockaddr_in *address, unsigned channel, const struct fir_import *import)
{
    struct session session;
    if (connect_session(&session, address) != 0)
        return 1;

    char name[UINT8_MAX] = { 0 };
    int status = read_handshake(&session, name, NULL);
    if (status == 0 && strcasecmp(name, supported_firmware) != 0) {
        fprintf(stderr, "Firmware %s: FIR imports require %s.\n", name, supported_firmware);
        status = 1;
    }
    if (status == 0)
        status = write_fir_import(&session, channel, import);
    close(session.fd);
    return status;
}
