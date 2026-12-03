#define _POSIX_C_SOURCE 200809L

#include "dsp408-cache.h"
#include "dsp408-broker.h"

#include <errno.h>
#include <float.h>
#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <time.h>

const char *const channels[CHANNEL_COUNT] = {
    "InA", "InB", "InC", "InD", "Out1", "Out2",
    "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"
};

// FIR408 V0113P, offsets from the start of the 50 configuration bytes.
static const struct block_location fir_gain[CHANNEL_COUNT] = {
    {0x02, 46}, {0x05, 34}, {0x08, 22}, {0x0b, 10},
    {0x0d, 18}, {0x0f, 26}, {0x11, 34}, {0x13, 42},
    {0x16, 0},  {0x18, 8},  {0x1a, 16}, {MUTE_BLOCK, 24}
};

enum {
    FIR_MODE_OFFSET = 586, MUTE_INPUTS_OFFSET = 32, MUTE_OUTPUTS_OFFSET = 34,
    V0104_INPUT_MUTE_ADDRESS = 0x580, V0104_OUTPUT_MUTE_ADDRESS = 0x582,
    V0104_OUTPUT_LIMITER_THRESHOLD_OFFSET = 16, V0104_LIMITER_THRESHOLD_OFF = 220,
    METER_COMPRESSOR_MASK = 40, METER_LIMITER_MASK = 41, V0104_METER_BYTES = 42,
    MINI_COMPRESSOR_MASK = 28, MINI_INPUT_SIGNAL = 29, MINI_INPUT_CLIP = 30, MINI_METER_BYTES = 31,
    MINI_DELAY_STEPS_PER_MS = 48, MINI_CHANNEL_COUNT = OUT_1 + MINI_OUTPUT_COUNT,
    MINI_NAME_BLOCKS = (1u << 0) | (1u << 1) | (1u << 2) | (1u << 3) | (1u << 5) | (1u << 6),
    MINI_CHANNEL_BLOCKS = MINI_NAME_BLOCKS | (1u << 8),
};

const char *const fir_mode_names[] = { "iir", "fir" };

static struct block_location fir_mode_location(unsigned channel)
{
    unsigned address = FIR_MODE_OFFSET + FIR_OUTPUT_RECORD_STRIDE * (channel - OUT_1);
    return (struct block_location) {address / BLOCK_DATA_SIZE, address % BLOCK_DATA_SIZE};
}

static const uint8_t *meter_slot(const uint8_t *payload, unsigned channel)
{
    return payload + 4 + 3 * channel;
}

static bool fir408_meter_slot_silent(const uint8_t *slot)
{
    // The FIR408 editor treats an integer high byte of 0xFF as zero amplitude.
    return slot[1] == 0xff;
}

static uint32_t meter_amplitude_bits(const uint8_t *slot)
{
    // Wire bytes a, b, c form the word 0xBBAACC00.
    return ((uint32_t)read_u16(slot) << 16) | ((uint32_t)slot[2] << 8);
}

static bool fir408_meter_slot_valid(const uint8_t *slot)
{
    // The silence sentinel is valid. Other samples must be finite and nonnegative.
    return fir408_meter_slot_silent(slot) || meter_amplitude_bits(slot) < 0x7f800000;
}

enum meter_scale { METER_LEGACY, METER_FIR408_V0113P, METER_FIR408_V0115P, METER_V0104, METER_MINI };

static enum meter_scale meter_scale_for(const char *name)
{
    if (classic_meter_firmware_for(name))
        return METER_V0104;
    if (mini_firmware_for(name))
        return METER_MINI;
    if (strcasecmp(name, fir408_v0115p_firmware) == 0)
        return METER_FIR408_V0115P;
    return strcasecmp(name, supported_firmware) == 0 ? METER_FIR408_V0113P : METER_LEGACY;
}

static double editor_meter_level_db(const uint8_t *slot)
{
    _Static_assert(sizeof(float) == sizeof(uint32_t) && FLT_RADIX == 2 &&
                   FLT_MANT_DIG == 24 && FLT_MAX_EXP == 128, "DSP meters require binary32");
    uint32_t bits = meter_amplitude_bits(slot);
    float amplitude;
    memcpy(&amplitude, &bits, sizeof(amplitude));
    if (!isfinite(amplitude) || amplitude < 0.0f)
        return NAN;
    return 20.0 * log10(amplitude == 0.0f ? 1e-7 : (double)amplitude);
}

static double fir408_editor_meter_level_db(const uint8_t *slot)
{
    if (!fir408_meter_slot_valid(slot))
        return NAN;
    return fir408_meter_slot_silent(slot) ? -140.0 : editor_meter_level_db(slot);
}

static double meter_level_db(const uint8_t *payload, unsigned channel, enum meter_scale scale)
{
    const uint8_t *slot = meter_slot(payload, channel);
    if (scale == METER_V0104)
        return editor_meter_level_db(slot);
    if (scale == METER_MINI) {
        uint32_t raw = meter_amplitude_bits(slot);
        if (raw == UINT32_C(0xffffff00))
            raw = 0;
        return 20.0 * log10((raw + 1e-6) / 0x1p27);
    }
    if (scale == METER_FIR408_V0115P)
        return fir408_editor_meter_level_db(slot);
    if (scale == METER_FIR408_V0113P) {
        if (!fir408_meter_slot_valid(slot))
            return NAN;
        if (fir408_meter_slot_silent(slot))
            return -60.0;
    }
    double raw = read_u16(slot) + slot[2] / 256.0;
    // Empirically calibrated scale from MeterLevelDecoder in the Java project.
    double level = (raw - 15397.5257354183) / 21.1860578791;
    return level < -60.0 ? -60.0 : level;
}

static bool meter_limiter_active(const uint8_t *payload, unsigned channel)
{
    return channel >= OUT_1 && (payload[METER_LIMITER_MASK] & (1u << (channel - OUT_1))) != 0;
}

static bool has_meter_slot(unsigned channel, const struct compact_dsp_profile *compact, enum meter_scale scale)
{
    if (scale == METER_MINI)
        return channel < OUT_1 + MINI_OUTPUT_COUNT;
    return !compact || channel <= IN_B || (channel >= OUT_1 && channel < OUT_1 + compact->output_count);
}

enum meter_indicator { INDICATOR_OFF, INDICATOR_ON, INDICATOR_UNKNOWN };

struct output_dynamics {
    bool compressor_active;
    enum meter_indicator compressor, limiter;
};

uint32_t field_blocks(unsigned address, unsigned size)
{
    uint32_t blocks = 0;
    for (unsigned block = address / BLOCK_DATA_SIZE; block <= (address + size - 1) / BLOCK_DATA_SIZE; block++)
        blocks |= UINT32_C(1) << block;
    return blocks;
}

static unsigned v0104_output_ratio_address(const struct compact_dsp_profile *compact, unsigned output)
{
    return compact ? COMPACT_OUTPUT_RATIO_ADDRESS + COMPACT_OUTPUT_RECORD_STRIDE * output
                   : V0104_OUTPUT_RATIO_ADDRESS + V0104_OUTPUT_RECORD_STRIDE * output;
}

static enum meter_indicator v0104_dynamics_indicator(const uint8_t *config, uint32_t blocks,
                                                      bool active, unsigned address, uint16_t blocked)
{
    if (!active)
        return INDICATOR_OFF;
    uint32_t required = field_blocks(address, 2);
    if ((blocks & required) != required)
        return INDICATOR_UNKNOWN;
    return read_u16(config + address) == blocked ? INDICATOR_OFF : INDICATOR_ON;
}

static bool read_v0104_meter_dynamics(struct session *session, const struct compact_dsp_profile *compact,
                                     uint8_t payload[V0104_METER_BYTES], uint8_t *config, uint32_t blocks,
                                     struct output_dynamics dynamics[OUTPUT_COUNT])
{
    // Block reads reuse the same response buffer as the meter reply.
    memcpy(payload, session->response + 2, V0104_METER_BYTES);
    unsigned outputs = compact ? compact->output_count : OUTPUT_COUNT;
    uint32_t required = 0;
    for (unsigned output = 0; output < outputs; output++) {
        unsigned ratio = v0104_output_ratio_address(compact, output);
        if (payload[METER_COMPRESSOR_MASK] & (1u << output))
            required |= field_blocks(ratio, 2);
        if (payload[METER_LIMITER_MASK] & (1u << output))
            required |= field_blocks(ratio + V0104_OUTPUT_LIMITER_THRESHOLD_OFFSET, 2);
    }

    unsigned block_count = compact ? compact->block_count : V0104_BLOCK_COUNT;
    for (unsigned block = 0; (required & ~blocks) != 0 && block < block_count; block++) {
        uint32_t bit = UINT32_C(1) << block;
        if ((required & ~blocks & bit) == 0)
            continue;
        const char *error = compact ? query_compact_block(session, (uint8_t)block, compact)
                                    : query_v0104_block(session, (uint8_t)block);
        if (error != NULL)
            break;
        unsigned size = compact ? compact_configuration_block_size(block, compact)
                                : configuration_block_size(block, true);
        memcpy(config + block * BLOCK_DATA_SIZE, session->response + HEADER_SIZE + 2, size);
        blocks |= bit;
    }

    for (unsigned output = 0; output < outputs; output++) {
        unsigned ratio = v0104_output_ratio_address(compact, output);
        unsigned mask = 1u << output;
        bool compressor = (payload[METER_COMPRESSOR_MASK] & mask) != 0;
        dynamics[output] = (struct output_dynamics) {
            .compressor_active = compressor,
            .compressor = v0104_dynamics_indicator(config, blocks, compressor, ratio, 0),
            .limiter = v0104_dynamics_indicator(config, blocks, (payload[METER_LIMITER_MASK] & mask) != 0,
                                                ratio + V0104_OUTPUT_LIMITER_THRESHOLD_OFFSET,
                                                V0104_LIMITER_THRESHOLD_OFF),
        };
    }
    return (required & ~blocks) == 0;
}

static bool read_mini_meter_dynamics(struct session *session, uint8_t payload[MINI_METER_BYTES],
                                     const uint8_t *config, uint32_t blocks,
                                     struct output_dynamics dynamics[OUTPUT_COUNT])
{
    memcpy(payload, session->response + 2, MINI_METER_BYTES);
    bool complete = true;
    for (unsigned output = 0; output < MINI_OUTPUT_COUNT; output++) {
        bool active = (payload[MINI_COMPRESSOR_MASK] & (1u << output)) != 0;
        enum meter_indicator indicator = INDICATOR_OFF;
        if (active) {
            unsigned address = MINI_COMPRESSOR_ADDRESS + output * MINI_OUTPUT_STRIDE;
            unsigned block = address / BLOCK_DATA_SIZE;
            unsigned offset = address % BLOCK_DATA_SIZE;
            if (blocks & (UINT32_C(1) << block)) {
                indicator = config[address] ? INDICATOR_ON : INDICATOR_OFF;
            } else {
                if (complete)
                    complete = query_mini_block(session, (uint8_t)block) == NULL;
                if (complete)
                    indicator = session->response[HEADER_SIZE + 2 + offset] ? INDICATOR_ON : INDICATOR_OFF;
                else
                    indicator = INDICATOR_UNKNOWN;
            }
        }
        dynamics[output] = (struct output_dynamics){active, indicator, INDICATOR_UNKNOWN};
    }
    return complete;
}

static enum meter_indicator mini_input_indicator(uint8_t value)
{
    return value == 0 ? INDICATOR_OFF : value == 1 ? INDICATOR_ON : INDICATOR_UNKNOWN;
}

static const char *const indicator_text[] = {
    [INDICATOR_OFF] = "off", [INDICATOR_ON] = "on", [INDICATOR_UNKNOWN] = "unknown"
};

static const char *const indicator_json[] = {
    [INDICATOR_OFF] = "false", [INDICATOR_ON] = "true", [INDICATOR_UNKNOWN] = "null"
};

static void write_mini_input_indicators(FILE *out, const uint8_t *payload)
{
    fprintf(out, ",\"input_signal\":%s,\"input_clip\":%s",
            indicator_json[mini_input_indicator(payload[MINI_INPUT_SIGNAL])],
            indicator_json[mini_input_indicator(payload[MINI_INPUT_CLIP])]);
}

static enum meter_indicator overview_indicator(const struct output_dynamics *dynamics, enum meter_scale scale)
{
    if (scale == METER_MINI)
        return dynamics->compressor;
    if (dynamics->compressor == INDICATOR_ON || dynamics->limiter == INDICATOR_ON)
        return INDICATOR_ON;
    if (dynamics->compressor == INDICATOR_UNKNOWN || dynamics->limiter == INDICATOR_UNKNOWN)
        return INDICATOR_UNKNOWN;
    return INDICATOR_OFF;
}

static void print_meters(const uint8_t *payload, const char *name, const struct output_dynamics *dynamics)
{
    enum meter_scale scale = meter_scale_for(name);
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        if (!has_meter_slot(channel, compact, scale))
            continue;
        double level = meter_level_db(payload, channel, scale);
        const char *suffix = "";
        if (dynamics && channel >= OUT_1) {
            enum meter_indicator overview = overview_indicator(&dynamics[channel - OUT_1], scale);
            if (overview == INDICATOR_ON)
                suffix = "  LIMIT active";
            else if (overview == INDICATOR_UNKNOWN)
                suffix = "  LIMIT unknown";
        } else if (scale != METER_MINI && meter_limiter_active(payload, channel)) {
            suffix = "  Limiter active";
        }
        if (isfinite(level))
            printf("%-4s %7.2f dB%s\n", channels[channel], level, suffix);
        else
            printf("%-4s unavailable%s\n", channels[channel], suffix);
    }
    if (scale == METER_MINI) {
        printf("Inputs SIGNAL %s\n", indicator_text[mini_input_indicator(payload[MINI_INPUT_SIGNAL])]);
        printf("Inputs CLIP %s\n", indicator_text[mini_input_indicator(payload[MINI_INPUT_CLIP])]);
    }
}

static const struct {
    uint32_t last_off;
    uint32_t first_on;
} fir408_clip_bounds[CHANNEL_COUNT] = {
    {0x3f34f100, 0x3f35a000}, // InA
    {0x3f34f100, 0x3f364300}, // InB
    {0x3f343100, 0x3f35a000}, // InC
    {0x3f343100, 0x3f35a000}, // InD
    {0x3fafe800, 0x3fbb9400}, // Out1
    {0x3fafe800, 0x3fbb9400}, // Out2
    {0x3fafe800, 0x3fbb9400}, // Out3
    {0x3fafe800, 0x3fbb9400}, // Out4
    {0x3fafe800, 0x3fbb9400}, // Out5
    {0x3fafe800, 0x3fbb9400}, // Out6
    {0x3fb04e00, 0x3fbc6700}, // Out7
    {0x3fb05400, 0x3fbc9200}, // Out8
};

static enum meter_indicator meter_clip(const uint8_t *slot, unsigned channel, enum meter_scale scale)
{
    if (scale == METER_MINI)
        return INDICATOR_UNKNOWN;
    uint32_t bits = meter_amplitude_bits(slot);
    if (scale == METER_V0104) {
        if (bits == 0x80000000)
            return INDICATOR_OFF; // The editor also decodes negative zero as silence.
        if (bits >= 0x7f800000)
            return INDICATOR_UNKNOWN;
    } else {
        if (scale == METER_LEGACY || !fir408_meter_slot_valid(slot))
            return INDICATOR_UNKNOWN;
        if (fir408_meter_slot_silent(slot))
            return INDICATOR_OFF;
    }

    if (scale == METER_V0104 || scale == METER_FIR408_V0115P) {
        // The meter reply discards the low byte of the full Float32 threshold.
        uint32_t ambiguous = channel < OUT_1 ? 0x3f353b00 : 0x3fb4ce00;
        return bits < ambiguous ? INDICATOR_OFF : bits > ambiguous ? INDICATOR_ON : INDICATOR_UNKNOWN;
    }
    // Nonnegative finite binary32 encodings sort in amplitude order.
    if (bits <= fir408_clip_bounds[channel].last_off)
        return INDICATOR_OFF;
    if (bits >= fir408_clip_bounds[channel].first_on)
        return INDICATOR_ON;
    return INDICATOR_UNKNOWN;
}

static void write_level_field(FILE *out, const char *field, double level)
{
    fprintf(out, ",\"%s\":", field);
    if (isfinite(level))
        fprintf(out, "%.2f", level);
    else
        fputs("null", out);
}

static void write_meter_fields(FILE *out, const uint8_t *payload, unsigned channel,
                               enum meter_scale scale, uint8_t active_limiters,
                               const struct output_dynamics *dynamics)
{
    const uint8_t *slot = meter_slot(payload, channel);
    double level = meter_level_db(payload, channel, scale);
    write_level_field(out, "level_db", level);
    if (scale == METER_FIR408_V0113P)
        write_level_field(out, "editor_level_db", fir408_editor_meter_level_db(slot));
    else if (scale == METER_V0104 || scale == METER_FIR408_V0115P || scale == METER_MINI)
        write_level_field(out, "editor_level_db", level);
    const char *limiter = "null";
    if (channel >= OUT_1 && scale != METER_MINI)
        limiter = active_limiters & (1u << (channel - OUT_1)) ? "true" : "false";
    enum meter_indicator clip = meter_clip(slot, channel, scale);
    fprintf(out, ",\"limiter_active\":%s,\"clip\":%s", limiter, indicator_json[clip]);
    if (dynamics && channel >= OUT_1) {
        const struct output_dynamics *output = &dynamics[channel - OUT_1];
        fprintf(out, ",\"output_dynamics\":{\"compressor_active\":%s,\"compressor_indicator\":%s,"
                     "\"limiter_indicator\":%s,\"overview_indicator\":%s}",
                output->compressor_active ? "true" : "false", indicator_json[output->compressor],
                indicator_json[output->limiter], indicator_json[overview_indicator(output, scale)]);
    }
}

static void print_clip(const uint8_t *payload, enum meter_scale scale, const struct compact_dsp_profile *compact)
{
    if (scale == METER_MINI) {
        printf("Inputs CLIP %s\n", indicator_text[mini_input_indicator(payload[MINI_INPUT_CLIP])]);
        return;
    }
    unsigned count = scale == METER_V0104 ? CHANNEL_COUNT : IN_B + 1;
    for (unsigned channel = 0; channel < count; channel++) {
        if (!has_meter_slot(channel, compact, scale))
            continue;
        enum meter_indicator clip = meter_clip(meter_slot(payload, channel), channel, scale);
        printf("%s CLIP %s\n", channels[channel], indicator_text[clip]);
    }
}

int read_meters(struct session *session, const char *name, bool clip_only)
{
    const char *error = query_meters(session, name);
    if (error != NULL) {
        fprintf(stderr, "DSP meters: %s\n", error);
        return 1;
    }
    printf("DSP: %s\n", name);
    const uint8_t *payload = session->response + 2;
    enum meter_scale scale = meter_scale_for(name);
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    if (clip_only) {
        print_clip(payload, scale, compact);
    } else if (scale == METER_V0104) {
        uint8_t copy[V0104_METER_BYTES], config[V0104_CONFIG_SIZE];
        struct output_dynamics dynamics[OUTPUT_COUNT];
        read_v0104_meter_dynamics(session, compact, copy, config, 0, dynamics);
        print_meters(copy, name, dynamics);
    } else if (scale == METER_MINI) {
        uint8_t copy[MINI_METER_BYTES];
        struct output_dynamics dynamics[OUTPUT_COUNT];
        read_mini_meter_dynamics(session, copy, NULL, 0, dynamics);
        print_meters(copy, name, dynamics);
    } else {
        print_meters(payload, name, NULL);
    }
    return 0;
}

int write_meters_json(struct session *session, const char *name, FILE *output, uint8_t enabled_limiters,
                      bool *dynamics_complete)
{
    const char *error = query_meters(session, name);
    if (error != NULL) {
        int saved = errno;
        fprintf(stderr, "DSP meters: %s\n", error);
        errno = saved;
        return 1;
    }

    const uint8_t *payload = session->response + 2;
    enum meter_scale scale = meter_scale_for(name);
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    uint8_t copy[V0104_METER_BYTES], config[V0104_CONFIG_SIZE];
    struct output_dynamics dynamics[OUTPUT_COUNT];
    bool complete = true;
    if (scale == METER_V0104) {
        complete = read_v0104_meter_dynamics(session, compact, copy, config, 0, dynamics);
        payload = copy;
    } else if (scale == METER_MINI) {
        complete = read_mini_meter_dynamics(session, copy, NULL, 0, dynamics);
        payload = copy;
    }
    if (dynamics_complete)
        *dynamics_complete = complete;
    uint8_t active_limiters = scale == METER_MINI ? 0 : payload[METER_LIMITER_MASK] & enabled_limiters;
    fprintf(output, "{\"firmware\":\"%s\"", name);
    if (scale == METER_MINI)
        write_mini_input_indicators(output, payload);
    fputs(",\"channels\":[", output);
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        if (!has_meter_slot(channel, compact, scale))
            continue;
        fprintf(output, "%s{\"id\":\"%s\"", channel == 0 ? "" : ",", channels[channel]);
        write_meter_fields(output, payload, channel, scale, active_limiters,
                           scale == METER_V0104 || scale == METER_MINI ? dynamics : NULL);
        fputc('}', output);
    }
    fputs("]}\n", output);
    return fflush(output) == EOF || ferror(output);
}

void decode_name(char *name, const uint8_t *bytes, size_t size)
{
    while (size > 0 && (bytes[size - 1] == 0 || bytes[size - 1] == ' '))
        size--;
    for (size_t i = 0; i < size; i++)
        name[i] = printable_ascii(bytes[i]) ? (char)bytes[i] : '?';
    name[size] = '\0';
}

// Device identity and decoded names contain only printable ASCII.
static void write_json_string(FILE *out, const char *value)
{
    fputc('"', out);
    for (; *value != '\0'; value++) {
        if (*value == '"' || *value == '\\')
            fputc('\\', out);
        fputc(*value, out);
    }
    fputc('"', out);
}

void print_json_string(const char *value)
{
    write_json_string(stdout, value);
}

const char *query_preset_slot(struct session *session, unsigned index, struct dsp_preset_directory *directory)
{
    if (index >= (directory ? PRESET_COUNT : MINI_PRESET_COUNT))
        return "invalid preset directory index";
    uint8_t body[] = { PRESET_DIRECTORY, (uint8_t)index };
    const char *error = exchange(session, body, sizeof(body), PRESET_DIRECTORY);
    if (error == NULL && directory) {
        memcpy(directory->names[index], session->response + HEADER_SIZE + 2, PRESET_NAME_SIZE);
        directory->slots |= UINT32_C(1) << index;
    }
    return error;
}

static void decode_preset_directory_name(char *label, const uint8_t *bytes, bool mini)
{
    if (!mini) {
        decode_name(label, bytes, PRESET_NAME_SIZE);
        return;
    }
    uint8_t text[PRESET_NAME_SIZE];
    // The Mini directory editor displays internal NULs as spaces.
    for (unsigned index = 0; index < PRESET_NAME_SIZE; index++)
        text[index] = bytes[index] == 0 ? ' ' : bytes[index];
    decode_name(label, text, sizeof(text));
}

static size_t fixed_name_length(const uint8_t *bytes, size_t width)
{
    const uint8_t *end = memchr(bytes, 0, width);
    return end ? (size_t)(end - bytes) : width;
}

static void decode_active_preset_name(char *label, const uint8_t *record, bool mini)
{
    size_t length = mini ? fixed_name_length(record, PRESET_NAME_SIZE) : PRESET_NAME_SIZE;
    decode_name(label, record, length);
}

int read_preset_label(struct session *session, unsigned slot, char label[PRESET_NAME_SIZE + 1], bool mini)
{
    if (slot == 0) {
        uint8_t record[PRESET_NAME_SIZE];
        const char *error = mini ? query_mini_record(session, ACTIVE_PRESET_NAME_OFFSET, record, sizeof(record))
                                 : query_record(session, ACTIVE_PRESET_NAME_OFFSET, record, sizeof(record));
        if (error != NULL) {
            fprintf(stderr, "Active preset name: %s\n", error);
            return 1;
        }
        decode_active_preset_name(label, record, mini);
        return 0;
    }

    struct dsp_preset_directory *directory = session->capture ? &session->capture->presets : NULL;
    const char *error = query_preset_slot(session, slot - 1, directory);
    if (error != NULL) {
        fprintf(stderr, "Preset U%02u: %s\n", slot, error);
        return 1;
    }
    decode_preset_directory_name(label, session->response + HEADER_SIZE + 2, mini);
    return 0;
}

static void write_preset_fields(FILE *out, unsigned slot, const char *label)
{
    if (slot == 0)
        fputs("\"slot\":\"active\"", out);
    else
        fprintf(out, "\"slot\":\"U%02u\"", slot);
    fputs(",\"name\":", out);
    write_json_string(out, label);
}

int read_preset_name(struct session *session, const char *name, unsigned slot, bool json)
{
    unsigned max_slot = preset_slot_count(name);
    if (slot > max_slot) {
        fprintf(stderr, "Preset names on %s use slots U01 through U%02u.\n", name, max_slot);
        return 2;
    }
    char label[PRESET_NAME_SIZE + 1];
    if (read_preset_label(session, slot, label, mini_firmware_for(name) != NULL) != 0)
        return 1;
    if (json) {
        printf("{\"firmware\":\"%s\",", name);
        write_preset_fields(stdout, slot, label);
        puts("}");
    } else {
        puts(label);
    }
    return 0;
}

static void write_preset_list(FILE *out, const char *firmware, const char *active, const uint8_t *names,
                              unsigned count, const uint8_t *flags, unsigned active_plus_one, bool json)
{
    bool mini = mini_firmware_for(firmware) != NULL;
    if (json) {
        fputs("{\"firmware\":", out);
        write_json_string(out, firmware);
        if (active_plus_one) {
            unsigned slot = active_plus_one - 1;
            fprintf(out, ",\"active_slot\":\"%c%02u\"", slot ? 'U' : 'F', slot);
        }
        fputs(",\"active_name\":", out);
        write_json_string(out, active);
        fputs(",\"slots\":[", out);
    } else {
        fprintf(out, "DSP: %s\nActive preset name: %s\n", firmware, active);
    }
    for (unsigned index = 0; index < count; index++) {
        char label[PRESET_NAME_SIZE + 1];
        decode_preset_directory_name(label, names + index * PRESET_NAME_SIZE, mini);
        bool available = flags == NULL || flags[index] == 0xff;
        if (json) {
            fputs(index == 0 ? "{" : ",{", out);
            write_preset_fields(out, index + 1, label);
            if (flags != NULL)
                fprintf(out, ",\"available\":%s", available ? "true" : "false");
            fputc('}', out);
        } else {
            fprintf(out, "U%02u %s%s\n", index + 1, label, available ? "" : " (empty)");
        }
    }
    if (json)
        fputs("]}\n", out);
}

void write_preset_directory(FILE *out, const char *firmware, const char *active,
                            const struct dsp_preset_directory *directory, bool json)
{
    uint8_t flags[PRESET_COUNT];
    for (unsigned i = 0; i < PRESET_COUNT; i++)
        flags[i] = (directory->occupied & (UINT32_C(1) << i)) ? UINT8_MAX : 0;
    write_preset_list(out, firmware, active, (const uint8_t *)&directory->names, PRESET_COUNT,
                      directory->availability_known ? flags : NULL, directory->active_plus_one, json);
}

void record_preset_flags(struct dsp_preset_directory *directory, const uint8_t flags[PRESET_COUNT])
{
    directory->occupied = 0;
    for (unsigned i = 0; i < PRESET_COUNT; i++)
        if (flags[i] == UINT8_MAX)
            directory->occupied |= UINT32_C(1) << i;
    directory->availability_known = true;
}

const char *query_preset_availability(struct session *session, unsigned count)
{
    const uint8_t command = PRESET_AVAILABILITY;
    const char *error = exchange(session, &command, 1, command);
    if (error == NULL && session->response[4] != 1 + count)
        return "unexpected preset availability reply length";
    if (!error && session->capture && count == PRESET_COUNT)
        record_preset_flags(&session->capture->presets, session->response + HEADER_SIZE + 1);
    return error;
}

static int read_flagged_presets(struct session *session, const char *name, unsigned count, bool json)
{
    const char *error = query_preset_availability(session, count);
    if (error != NULL) {
        fprintf(stderr, "DSP preset availability: %s\n", error);
        return 1;
    }
    uint8_t flags[MINI_PRESET_COUNT];
    memcpy(flags, session->response + HEADER_SIZE + 1, count);

    uint8_t names[MINI_PRESET_COUNT * PRESET_NAME_SIZE];
    for (unsigned index = 0; index < count; index++) {
        error = query_preset_slot(session, index, NULL);
        if (error != NULL) {
            fprintf(stderr, "Preset U%02u: %s\n", index + 1, error);
            return 1;
        }
        memcpy(names + index * PRESET_NAME_SIZE, session->response + HEADER_SIZE + 2, PRESET_NAME_SIZE);
    }

    char active[PRESET_NAME_SIZE + 1];
    if (read_preset_label(session, 0, active, mini_firmware_for(name) != NULL) != 0)
        return 1;
    write_preset_list(stdout, name, active, names, count, flags, 0, json);
    return 0;
}

int read_presets(struct session *session, const char *name, bool json)
{
    unsigned count = preset_slot_count(name);
#ifdef DSP408_ENABLE_USB
    if (session->usb)
        return read_flagged_presets(session, name, count, json);
#endif
    if (count != PRESET_COUNT)
        return read_flagged_presets(session, name, count, json);

    char active[PRESET_NAME_SIZE + 1];
    struct dsp_preset_directory directory = {0};
    unsigned first_slot = 0;
    uint8_t first_name[PRESET_NAME_SIZE];
    if ((session->capture && !query_active_slot(session, &first_slot, PRESET_COUNT)) ||
        query_record(session, ACTIVE_PRESET_NAME_OFFSET, first_name, sizeof(first_name)))
        return 1;
    decode_name(active, first_name, sizeof(first_name));
    for (unsigned index = 0; index < PRESET_COUNT; index++) {
        const char *error = query_preset_slot(session, index, &directory);
        if (error != NULL) {
            fprintf(stderr, "Preset U%02u: %s\n", index + 1, error);
            return 1;
        }
    }
    if (session->capture) {
        unsigned slot;
        uint8_t last_name[PRESET_NAME_SIZE];
        if (query_preset_availability(session, PRESET_COUNT))
            return 1;
        record_preset_flags(&directory, session->response + HEADER_SIZE + 1);
        if (query_record(session, ACTIVE_PRESET_NAME_OFFSET, last_name, sizeof(last_name)) ||
            !query_active_slot(session, &slot, PRESET_COUNT) || first_slot != slot ||
            memcmp(first_name, last_name, sizeof(first_name)) != 0)
            return 1;
        directory.active_plus_one = slot + 1;
        session->capture->presets = directory;
    }
    write_preset_directory(stdout, name, active, &directory, json);
    return 0;
}

static unsigned channel_name_address(unsigned channel, bool v0104, const struct compact_dsp_profile *compact)
{
    if (compact)
        return channel < OUT_1 ? 16 + 140 * channel : 296 + 100 * (channel - OUT_1);
    if (v0104)
        return channel < OUT_1 ? 16 + 140 * channel : 576 + 104 * (channel - OUT_1);
    return channel < OUT_1 ? 16 + 138 * channel : 568 + 108 * (channel - OUT_1);
}

static unsigned v0104_gain_address(unsigned channel)
{
    // The v1.05 editor reads phase and delay immediately after the gain word.
    return channel < OUT_1 ? 0x94 + 140 * channel : 0x100 + 104 * channel;
}

static const char *query_name(struct session *session, unsigned channel, uint8_t record[CHANNEL_NAME_SIZE])
{
    return query_record(session, channel_name_address(channel, false, NULL), record, CHANNEL_NAME_SIZE);
}

static unsigned mini_name_address(unsigned channel)
{
    return channel < OUT_1 ? 16 + MINI_INPUT_STRIDE * channel : 112 + MINI_OUTPUT_STRIDE * (channel - OUT_1);
}

#ifdef DSP408_ENABLE_USB
static int read_mini_config_blocks(struct session *session, uint32_t blocks,
                                   uint8_t config[MINI_CONFIG_SIZE])
{
    for (unsigned block = 0; block < MINI_BLOCK_COUNT; block++) {
        if (!(blocks & (UINT32_C(1) << block)))
            continue;
        const char *error = query_mini_block(session, (uint8_t)block);
        if (error != NULL) {
            fprintf(stderr, "DSP block 0x%02X: %s\n", block, error);
            return 1;
        }
        memcpy(config + block * BLOCK_DATA_SIZE, session->response + HEADER_SIZE + 2,
               session->response[4] - 2);
    }
    return 0;
}

static void print_mini_link_groups(const uint16_t masks[4], unsigned first, bool json)
{
    if (!compact_link_bank_valid(masks, 4)) {
        fputs(json ? "null" : "unknown (invalid masks)", stdout);
        return;
    }
    if (json)
        putchar('[');
    const char *group_separator = "";
    for (unsigned owner = 0; owner < 4; owner++) {
        if (masks[owner] == 0)
            continue;
        printf("%s%s", group_separator, json ? "[" : "");
        const char *member_separator = "";
        for (unsigned member = owner; member < 4; member++) {
            if (masks[owner] & (1u << member)) {
                fputs(member_separator, stdout);
                printf(json ? "\"%s\"" : "%s", channels[first + member]);
                member_separator = json ? "," : "+";
            }
        }
        if (json)
            putchar(']');
        group_separator = json ? "," : ", ";
    }
    if (json)
        putchar(']');
}

static void print_mini_link_bank(const uint8_t *config, unsigned first, bool json)
{
    bool input = first == IN_A;
    unsigned base = input ? 38 : 184;
    unsigned stride = input ? MINI_INPUT_STRIDE : MINI_OUTPUT_STRIDE;
    uint16_t masks[4];
    for (unsigned index = 0; index < 4; index++)
        masks[index] = (uint16_t)read_u16(config + base + stride * index);

    if (json)
        printf("\"%s\":{\"raw_masks\":[%u,%u,%u,%u],\"groups\":",
               input ? "inputs" : "outputs", (unsigned)masks[0], (unsigned)masks[1],
               (unsigned)masks[2], (unsigned)masks[3]);
    else {
        const char *label = input ? "Inputs" : "Outputs";
        printf("%s raw masks %04X %04X %04X %04X\n%s groups ", label,
               (unsigned)masks[0], (unsigned)masks[1], (unsigned)masks[2], (unsigned)masks[3], label);
    }
    print_mini_link_groups(masks, first, json);
    putchar(json ? '}' : '\n');
}

int read_mini_links(struct session *session, const char *name, bool json)
{
    uint8_t config[MINI_CONFIG_SIZE];
    if (read_mini_config_blocks(session, MINI_CHANNEL_BLOCKS, config) != 0)
        return 1;
    if (json)
        printf("{\"firmware\":\"%s\",", name);
    else
        printf("DSP: %s\n", name);
    print_mini_link_bank(config, IN_A, json);
    if (json)
        putchar(',');
    print_mini_link_bank(config, OUT_1, json);
    if (json)
        puts("}");
    return 0;
}
#endif

static void decode_mini_channel_name(char *label, const uint8_t *bytes)
{
    // The editor stops at NUL, keeps spaces and uses its Windows ANSI code page.
    size_t length = fixed_name_length(bytes, CHANNEL_NAME_SIZE);
    for (size_t index = 0; index < length; index++)
        label[index] = printable_ascii(bytes[index]) ? (char)bytes[index] : '?';
    label[length] = '\0';
}

#ifdef DSP408_ENABLE_USB
static int read_mini_names(struct session *session, const char *name)
{
    uint8_t config[MINI_CONFIG_SIZE];
    if (read_mini_config_blocks(session, MINI_NAME_BLOCKS, config) != 0)
        return 1;

    printf("DSP: %s\n", name);
    for (unsigned channel = 0; channel < MINI_CHANNEL_COUNT; channel++) {
        char label[CHANNEL_NAME_SIZE + 1];
        decode_mini_channel_name(label, config + mini_name_address(channel));
        printf("%s Name %s\n", channels[channel], label);
    }
    return 0;
}
#endif

int read_names(struct session *session, const char *name)
{
#ifdef DSP408_ENABLE_USB
    if (session->usb && mini_firmware_for(name))
        return read_mini_names(session, name);
#endif
    char names[CHANNEL_COUNT][CHANNEL_NAME_SIZE + 1];
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        uint8_t record[CHANNEL_NAME_SIZE];
        const char *error = query_name(session, channel, record);
        if (error != NULL) {
            fprintf(stderr, "%s Name: %s\n", channels[channel], error);
            return 1;
        }
        decode_name(names[channel], record, sizeof(record));
    }
    printf("DSP: %s\n", name);
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++)
        printf("%s Name %s\n", channels[channel], names[channel]);
    return 0;
}

static unsigned delay_offset(unsigned channel)
{
    // InA's delay continues at the start of the next block.
    return channel == IN_A ? 0 : fir_gain[channel].offset + DELAY_OFFSET;
}

double gain_db(unsigned raw)
{
    return raw <= 80 ? ((int)raw - 120) / 2.0 : ((int)raw - 280) / 10.0;
}

static void write_delay_ms(FILE *out, unsigned raw, unsigned steps_per_ms, bool json)
{
    // Round upward so the editor's truncating input recovers the same DSP step.
    unsigned scale = json ? 1000000u : 1000u;
    unsigned fraction = ((raw % steps_per_ms) * scale + steps_per_ms - 1) / steps_per_ms;
    fprintf(out, "%u.%0*u", raw / steps_per_ms, json ? 6 : 3, fraction);
}

static const char *phase_state(unsigned raw)
{
    return raw ? "inverted" : "normal";
}

static const char *mute_state(unsigned raw)
{
    return raw ? "on" : "off";
}

static bool mute_raw(const uint8_t *data, unsigned channel)
{
    if (channel < OUT_1)
        return (data[MUTE_INPUTS_OFFSET] & (1u << channel)) != 0;
    return (data[MUTE_OUTPUTS_OFFSET] & (1u << (channel - OUT_1))) != 0;
}

static bool check_raw(unsigned channel, enum mode mode, unsigned raw, unsigned maximum)
{
    if (raw <= maximum)
        return true;
    fprintf(stderr, "DSP channel %s: invalid raw %s value %u\n",
            channels[channel], settings[mode].name, raw);
    return false;
}

struct channel_state {
    unsigned gain, delay, phase;
    bool muted;
};

static bool decode_channel_state(unsigned channel, const uint8_t *gain_phase, const uint8_t *delay,
                                 struct channel_state *state, bool v0104)
{
    state->gain = read_u16(gain_phase);
    state->phase = read_u16(gain_phase + PHASE_OFFSET);
    state->delay = read_u16(delay);
    return check_raw(channel, SET_GAIN, state->gain, GAIN_RAW_MAX) &&
           check_raw(channel, SET_DELAY, state->delay, DELAY_RAW_MAX) &&
           (v0104 || check_raw(channel, SET_PHASE, state->phase, PHASE_RAW_MAX));
}

static int read_fir_channels(struct session *session, struct channel_state state[CHANNEL_COUNT])
{
    const uint8_t *data = session->response + HEADER_SIZE + 2;
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        const char *error = query_block(session, fir_gain[channel].block);
        const uint8_t *gain_phase = data + fir_gain[channel].offset;
        uint8_t in_a_gain_phase[PHASE_OFFSET + 2];
        if (error == NULL && channel == IN_A) {
            memcpy(in_a_gain_phase, gain_phase, sizeof(in_a_gain_phase));
            gain_phase = in_a_gain_phase;
            error = query_block(session, IN_A_DELAY_BLOCK);
        }
        if (error != NULL) {
            fprintf(stderr, "DSP channel %s: %s\n", channels[channel], error);
            return 1;
        }
        if (!decode_channel_state(channel, gain_phase, data + delay_offset(channel), &state[channel], false))
            return 1;
    }

    // The last gain response (Out8) also contains the mute masks.
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++)
        state[channel].muted = mute_raw(data, channel);
    return 0;
}

static unsigned status_channel_count(const struct compact_dsp_profile *compact)
{
    return compact ? COMPACT_INPUT_COUNT + compact->output_count : CHANNEL_COUNT;
}

static unsigned status_channel(unsigned index, const struct compact_dsp_profile *compact)
{
    return compact && index >= COMPACT_INPUT_COUNT ? OUT_1 + index - COMPACT_INPUT_COUNT : index;
}

static unsigned compact_mute_address(const struct compact_dsp_profile *compact, bool input)
{
    // Both banks follow the final output's link word.
    return compact_link_address(OUT_1 + compact->output_count - 1) + (input ? 2 : 4);
}

static uint32_t status_blocks(bool v0104, bool include_names, const struct compact_dsp_profile *compact)
{
    uint32_t blocks;
    if (compact)
        blocks = field_blocks(compact_mute_address(compact, true), 4);
    else if (v0104)
        blocks = field_blocks(V0104_INPUT_MUTE_ADDRESS, 4);
    else
        blocks = (UINT32_C(1) << IN_A_DELAY_BLOCK) | (UINT32_C(1) << MUTE_BLOCK);
    if (include_names)
        blocks |= field_blocks(ACTIVE_PRESET_NAME_OFFSET, PRESET_NAME_SIZE);
    for (unsigned index = 0; index < status_channel_count(compact); index++) {
        unsigned channel = status_channel(index, compact);
        if (v0104) {
            unsigned address = compact ? compact_gain_address(channel) : v0104_gain_address(channel);
            blocks |= field_blocks(address, DELAY_OFFSET + 2);
        } else {
            blocks |= UINT32_C(1) << fir_gain[channel].block;
        }
        if (include_names)
            blocks |= field_blocks(channel_name_address(channel, v0104, compact), CHANNEL_NAME_SIZE);
    }
    return blocks;
}

int read_config_blocks(struct session *session, uint32_t blocks, uint8_t *config, bool v0104,
                              const struct compact_dsp_profile *compact)
{
    unsigned block_count = compact ? compact->block_count : v0104 ? V0104_BLOCK_COUNT : FIR_BLOCK_COUNT;
    for (unsigned block = 0; block < block_count; block++) {
        if ((blocks & (UINT32_C(1) << block)) == 0)
            continue;
        const char *error;
        unsigned size;
        if (compact) {
            error = query_compact_block(session, (uint8_t)block, compact);
            size = compact_configuration_block_size(block, compact);
        } else {
            error = v0104 ? query_v0104_block(session, (uint8_t)block) : query_block(session, (uint8_t)block);
            size = configuration_block_size(block, v0104);
        }
        if (error != NULL) {
            fprintf(stderr, "DSP configuration block 0x%02X: %s\n", block, error);
            return 1;
        }
        memcpy(config + block * BLOCK_DATA_SIZE, session->response + HEADER_SIZE + 2, size);
    }
    return 0;
}

static bool configuration_mute(const uint8_t *config, unsigned channel, bool v0104,
                               const struct compact_dsp_profile *compact)
{
    if (!v0104)
        return mute_raw(config + MUTE_BLOCK * BLOCK_DATA_SIZE, channel);
    bool input = channel < OUT_1;
    unsigned address = compact ? compact_mute_address(compact, input)
                               : input ? V0104_INPUT_MUTE_ADDRESS : V0104_OUTPUT_MUTE_ADDRESS;
    return (read_u16(config + address) & (1u << (input ? channel : channel - OUT_1))) != 0;
}

static bool decode_configuration(const uint8_t *config, struct channel_state state[CHANNEL_COUNT], bool v0104,
                                 const struct compact_dsp_profile *compact)
{
    for (unsigned index = 0; index < status_channel_count(compact); index++) {
        unsigned channel = status_channel(index, compact);
        unsigned gain_address, delay_address;
        if (v0104) {
            gain_address = compact ? compact_gain_address(channel) : v0104_gain_address(channel);
            delay_address = gain_address + DELAY_OFFSET;
        } else {
            struct block_location location = fir_gain[channel];
            unsigned delay_block = channel == IN_A ? IN_A_DELAY_BLOCK : location.block;
            gain_address = (unsigned)location.block * BLOCK_DATA_SIZE + location.offset;
            delay_address = delay_block * BLOCK_DATA_SIZE + delay_offset(channel);
        }
        if (!decode_channel_state(channel, config + gain_address, config + delay_address, &state[channel], v0104))
            return false;
        state[channel].muted = configuration_mute(config, channel, v0104, compact);
    }
    return true;
}

#ifdef DSP408_ENABLE_USB
static int read_mini_channel_configuration(struct session *session, uint8_t config[MINI_CONFIG_SIZE],
                                           struct channel_state state[MINI_CHANNEL_COUNT])
{
    enum {
        INPUT_GAIN_ADDRESS = 34, OUTPUT_GAIN_ADDRESS = 178,
        INPUT_MUTE_ADDRESS = 408, OUTPUT_MUTE_ADDRESS = 410
    };
    if (read_mini_config_blocks(session, MINI_CHANNEL_BLOCKS, config) != 0)
        return 1;

    for (unsigned channel = 0; channel < MINI_CHANNEL_COUNT; channel++) {
        bool input = channel < OUT_1;
        unsigned index = input ? channel : channel - OUT_1;
        unsigned address = input ? INPUT_GAIN_ADDRESS + MINI_INPUT_STRIDE * index
                                 : OUTPUT_GAIN_ADDRESS + MINI_OUTPUT_STRIDE * index;
        unsigned mask = read_u16(config + (input ? INPUT_MUTE_ADDRESS : OUTPUT_MUTE_ADDRESS));
        state[channel] = (struct channel_state) {
            .gain = read_u16(config + address), .phase = read_u16(config + address + PHASE_OFFSET),
            .delay = input ? 0 : read_u16(config + address + DELAY_OFFSET),
            .muted = (mask & (1u << index)) != 0
        };
        if (!check_raw(channel, SET_GAIN, state[channel].gain, GAIN_RAW_MAX) ||
            !check_raw(channel, SET_DELAY, state[channel].delay, DELAY_MS_MAX * MINI_DELAY_STEPS_PER_MS))
            return 1;
    }
    return 0;
}

static int read_mini_channels(struct session *session, const char *name)
{
    uint8_t config[MINI_CONFIG_SIZE];
    struct channel_state state[MINI_CHANNEL_COUNT];
    if (read_mini_channel_configuration(session, config, state) != 0)
        return 1;
    printf("DSP: %s\n", name);
    for (unsigned channel = 0; channel < MINI_CHANNEL_COUNT; channel++) {
        printf("%-4s Gain %6.1f dB  Delay ", channels[channel], gain_db(state[channel].gain));
        if (channel < OUT_1)
            fputs("n/a", stdout);
        else {
            write_delay_ms(stdout, state[channel].delay, MINI_DELAY_STEPS_PER_MS, false);
            fputs(" ms", stdout);
        }
        printf("  Phase %s  Mute %s\n", phase_state(state[channel].phase), mute_state(state[channel].muted));
    }
    return 0;
}
#endif

int read_channels(struct session *session, const char *name)
{
#ifdef DSP408_ENABLE_USB
    if (session->usb && mini_firmware_for(name))
        return read_mini_channels(session, name);
#endif
    struct channel_state state[CHANNEL_COUNT];
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    if (compact || strcasecmp(name, dsp408_v0104_firmware) == 0) {
        uint8_t config[V0104_CONFIG_SIZE];
        if (read_config_blocks(session, status_blocks(true, false, compact), config, true, compact) != 0 ||
            !decode_configuration(config, state, true, compact))
            return 1;
    } else if (read_fir_channels(session, state) != 0) {
        return 1;
    }

    printf("DSP: %s\n", name);
    for (unsigned index = 0; index < status_channel_count(compact); index++) {
        unsigned channel = status_channel(index, compact);
        printf("%-4s Gain %6.1f dB  Delay ", channels[channel], gain_db(state[channel].gain));
        write_delay_ms(stdout, state[channel].delay, DELAY_STEPS_PER_MS, false);
        printf(" ms  Phase %s  Mute %s\n",
               phase_state(state[channel].phase), mute_state(state[channel].muted));
    }
    return 0;
}

bool dsp_configuration_valid(const uint8_t config[FIR_CONFIG_SIZE])
{
    struct channel_state state[CHANNEL_COUNT];
    return decode_configuration(config, state, false, NULL);
}

static void write_status_json(FILE *out, const char *name, const uint8_t *config,
                              const struct channel_state state[CHANNEL_COUNT], const uint8_t *meters,
                              uint8_t enabled_limiters, const struct output_dynamics *dynamics)
{
    enum meter_scale scale = meter_scale_for(name);
    bool mini = scale == METER_MINI;
    bool v0104 = scale == METER_V0104;
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    char preset[PRESET_NAME_SIZE + 1];
    decode_active_preset_name(preset, config + ACTIVE_PRESET_NAME_OFFSET, mini);
    fputs("{\"firmware\":", out);
    write_json_string(out, name);
    fputs(",\"preset_name\":", out);
    write_json_string(out, preset);
    if (meters && mini)
        write_mini_input_indicators(out, meters);
    fputs(",\"channels\":[", out);
    unsigned count = mini ? MINI_CHANNEL_COUNT : status_channel_count(compact);
    uint8_t active_limiters = meters && !mini ? meters[METER_LIMITER_MASK] & enabled_limiters : 0;
    for (unsigned index = 0; index < count; index++) {
        unsigned channel = status_channel(index, compact);
        char label[CHANNEL_NAME_SIZE + 1];
        if (mini)
            decode_mini_channel_name(label, config + mini_name_address(channel));
        else
            decode_name(label, config + channel_name_address(channel, v0104, compact), CHANNEL_NAME_SIZE);
        const char *muted = state[channel].muted ? "true" : "false";
        fprintf(out, "%s{\"id\":", channel == 0 ? "" : ",");
        write_json_string(out, channels[channel]);
        fputs(",\"name\":", out);
        write_json_string(out, label);
        fprintf(out, ",\"gain_db\":%.1f,\"delay_ms\":", gain_db(state[channel].gain));
        if (mini && channel < OUT_1)
            fputs("null", out);
        else
            write_delay_ms(out, state[channel].delay, mini ? MINI_DELAY_STEPS_PER_MS : DELAY_STEPS_PER_MS, true);
        fprintf(out, ",\"phase\":\"%s\",\"muted\":%s", phase_state(state[channel].phase), muted);
        if (meters != NULL)
            write_meter_fields(out, meters, channel, scale, active_limiters, dynamics);
        fputc('}', out);
    }
    fputs("]}", out);
}

int write_cached_status_json(FILE *out, const struct dsp_cache *cache)
{
    static const char *const state_names[] = {
        [DSP_CACHE_SYNCING] = "syncing", [DSP_CACHE_READY] = "ready", [DSP_CACHE_OFFLINE] = "offline"
    };
    bool has_snapshot = cache->recorded_at_ms > 0;
    if ((unsigned)cache->state > DSP_CACHE_OFFLINE || (cache->state == DSP_CACHE_READY && !has_snapshot))
        return 1;

    char timestamp[20];
    struct channel_state state[CHANNEL_COUNT];
    if (has_snapshot) {
        int64_t seconds = cache->recorded_at_ms / 1000;
        time_t when = (time_t)seconds;
        struct tm utc;
        if ((int64_t)when != seconds || gmtime_r(&when, &utc) == NULL ||
            strftime(timestamp, sizeof(timestamp), "%Y-%m-%dT%H:%M:%S", &utc) != sizeof(timestamp) - 1 ||
            !decode_configuration(cache->config, state, false, NULL))
            return 1;
    }

    fprintf(out, "{\"state\":\"%s\",\"recorded_at\":", state_names[cache->state]);
    if (has_snapshot) {
        unsigned millis = (unsigned)(cache->recorded_at_ms % 1000);
        fprintf(out, "\"%s.%03uZ\",\"settings_version\":\"%" PRId64 "\",\"status\":",
                timestamp, millis, cache->recorded_at_ms);
        write_status_json(out, supported_firmware, cache->config, state, NULL, UINT8_MAX, NULL);
    } else {
        fputs("null,\"status\":null", out);
    }
    fputs("}\n", out);
    return fflush(out) == EOF || ferror(out);
}

int write_metered_status_json(FILE *out, const struct dsp_cache *cache, const uint8_t *meters)
{
    struct channel_state state[CHANNEL_COUNT];
    if (!decode_configuration(cache->config, state, false, NULL))
        return 1;
    write_status_json(out, supported_firmware, cache->config, state, meters, fir408_enabled_limiters(cache->config), NULL);
    fputc('\n', out);
    return fflush(out) == EOF || ferror(out);
}

int read_status(struct session *session, const char *name, bool include_meters)
{
    uint8_t config[FIR_CONFIG_SIZE];
    struct channel_state state[CHANNEL_COUNT];
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    bool v0104 = compact || strcasecmp(name, dsp408_v0104_firmware) == 0;
    bool mini = false;
    uint32_t blocks = MINI_CHANNEL_BLOCKS;
#ifdef DSP408_ENABLE_USB
    mini = session->usb && mini_firmware_for(name) != NULL;
    if (mini) {
        if (read_mini_channel_configuration(session, config, state) != 0)
            return 1;
    } else
#endif
    {
        blocks = status_blocks(v0104, true, compact);
        if (read_config_blocks(session, blocks, config, v0104, compact) != 0 ||
            !decode_configuration(config, state, v0104, compact))
            return 1;
    }

    const uint8_t *meters = NULL;
    uint8_t copy[V0104_METER_BYTES];
    struct output_dynamics dynamics[OUTPUT_COUNT];
    if (include_meters) {
        const char *error = query_meters(session, name);
        if (error != NULL) {
            fprintf(stderr, "DSP meters: %s\n", error);
            return 1;
        }
        meters = session->response + 2;
        if (v0104) {
            read_v0104_meter_dynamics(session, compact, copy, config, blocks, dynamics);
            meters = copy;
        } else if (mini) {
            read_mini_meter_dynamics(session, copy, config, blocks, dynamics);
            meters = copy;
        }
    }

    write_status_json(stdout, name, config, state, meters, UINT8_MAX, v0104 || mini ? dynamics : NULL);
    putchar('\n');
    if (fflush(stdout) == EOF || ferror(stdout)) {
        fputs("DSP status: Failed to write JSON output\n", stderr);
        return 1;
    }
    return 0;
}

static void print_route(unsigned mask)
{
    if (mask == 0) {
        fputs("off", stdout);
        return;
    }
    const char *separator = "";
    for (unsigned input = IN_A; input <= IN_D; input++) {
        if ((mask & (1u << input)) != 0) {
            printf("%s%s", separator, channels[input]);
            separator = "+";
        }
    }
}

enum { MATRIX_ROW_SIZE = 2 + 2 * (IN_D + 1) };

static const char *query_matrix_row(struct session *session, const struct compact_dsp_profile *compact,
                                    bool v0104, unsigned channel, uint8_t row[MATRIX_ROW_SIZE])
{
    unsigned address = channel_name_address(channel, v0104, compact) + CHANNEL_NAME_SIZE;
    if (compact)
        return query_compact_record(session, compact, address, row, 2 + 2 * COMPACT_INPUT_COUNT);
    return v0104 ? query_v0104_record(session, address, row, MATRIX_ROW_SIZE)
                 : query_record(session, address, row, MATRIX_ROW_SIZE);
}

static bool valid_matrix_row(unsigned channel, const uint8_t *row, unsigned input_count)
{
    if (!check_raw(channel, SET_ROUTE, read_u16(row), (1u << input_count) - 1))
        return false;
    for (unsigned source = 0; source < input_count; source++) {
        if (!check_raw(channel, SET_MATRIX_GAIN, read_u16(row + 2 + 2 * source), MATRIX_GAIN_RAW_MAX))
            return false;
    }
    return true;
}

static void print_matrix_row_json(unsigned channel, unsigned route, const unsigned *gains, unsigned input_count)
{
    printf("%s{\"channel\":\"%s\",\"inputs\":[", channel == OUT_1 ? "" : ",", channels[channel]);
    for (unsigned input = IN_A; input < input_count; input++) {
        printf("%s{\"channel\":\"%s\",\"enabled\":%s,\"gain_db\":",
               input == IN_A ? "" : ",", channels[input],
               route >= (1u << input_count) ? "null" : (route & (1u << input)) ? "true" : "false");
        if (gains && gains[input] <= MATRIX_GAIN_RAW_MAX)
            printf("%.1f}", gain_db(gains[input]));
        else
            fputs("null}", stdout);
    }
    fputs("]}", stdout);
}

#ifdef DSP408_ENABLE_USB
static int read_mini_matrix(struct session *session, const char *name, bool json)
{
    enum { MATRIX_BLOCKS = (1u << 2) | (1u << 3) | (1u << 5) | (1u << 6) };
    uint8_t config[MINI_CONFIG_SIZE];
    if (read_mini_config_blocks(session, MATRIX_BLOCKS, config) != 0)
        return 1;

    printf(json ? "{\"firmware\":\"%s\",\"outputs\":[" : "DSP: %s\n", name);
    for (unsigned channel = OUT_1; channel < MINI_CHANNEL_COUNT; channel++) {
        unsigned route = read_u16(config + mini_name_address(channel) + CHANNEL_NAME_SIZE) & ROUTE_MASK_MAX;
        if (json) {
            print_matrix_row_json(channel, route, NULL, IN_D + 1);
            continue;
        }
        printf("%s Route ", channels[channel]);
        print_route(route);
        putchar('\n');
    }
    if (json)
        puts("]}");
    return 0;
}
#endif

int read_matrix(struct session *session, const char *name, bool json)
{
#ifdef DSP408_ENABLE_USB
    if (session->usb && mini_firmware_for(name))
        return read_mini_matrix(session, name, json);
#endif
    struct {
        unsigned route, gain[IN_D + 1];
    } state[OUT_8 - OUT_1 + 1];
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    unsigned input_count = compact ? COMPACT_INPUT_COUNT : IN_D + 1;
    unsigned output_count = compact ? compact->output_count : OUTPUT_COUNT;
    bool v0104 = strcasecmp(name, dsp408_v0104_firmware) == 0;
    for (unsigned row = 0; row < output_count; row++) {
        unsigned channel = OUT_1 + row;
        uint8_t record[MATRIX_ROW_SIZE];
        const char *error = query_matrix_row(session, compact, v0104, channel, record);
        if (error != NULL) {
            fprintf(stderr, "DSP matrix %s: %s\n", channels[channel], error);
            return 1;
        }
        unsigned mask = read_u16(record);
        state[row].route = v0104 ? mask & ROUTE_MASK_MAX : mask;
        for (unsigned input = 0; input < input_count; input++)
            state[row].gain[input] = read_u16(record + 2 + 2 * input);
    }

    printf(json ? "{\"firmware\":\"%s\",\"outputs\":[" : "DSP: %s\n", name);
    for (unsigned row = 0; row < output_count; row++) {
        unsigned channel = OUT_1 + row;
        if (json) {
            print_matrix_row_json(channel, state[row].route, state[row].gain, input_count);
            continue;
        }
        printf("%s Route ", channels[channel]);
        if (state[row].route < (1u << input_count))
            print_route(state[row].route);
        else
            fputs("unknown", stdout);
        for (unsigned input = IN_A; input < input_count; input++) {
            unsigned raw = state[row].gain[input];
            if (raw <= MATRIX_GAIN_RAW_MAX)
                printf("  %s %.1f dB", channels[input], gain_db(raw));
            else
                printf("  %s unknown", channels[input]);
        }
        putchar('\n');
    }
    if (json)
        puts("]}");
    return 0;
}

int read_fir_mode(struct session *session, const char *name, unsigned channel, bool json)
{
    struct block_location location = fir_mode_location(channel);
    const char *error = query_block(session, location.block);
    if (error != NULL) {
        fprintf(stderr, "%s FIR/IIR: %s\n", channels[channel], error);
        return 1;
    }
    unsigned actual = session->response[HEADER_SIZE + 2 + location.offset];
    if (actual > MODE_FIR) {
        fprintf(stderr, "%s FIR/IIR: invalid raw value %u.\n", channels[channel], actual);
        return 1;
    }
    if (json)
        printf("{\"firmware\":\"%s\",\"channel\":\"%s\",\"mode\":\"%s\"}\n",
               name, channels[channel], fir_mode_names[actual]);
    else
        printf("DSP: %s\n%s FIR/IIR %s\n", name, channels[channel], fir_mode_names[actual]);
    return 0;
}

static void start_write_readback(unsigned channel, const char *key)
{
    printf("{\"ok\":true,\"readback\":{\"id\":\"%s\",\"%s\":", channels[channel], key);
}

int write_name(struct session *session, unsigned channel, const uint8_t target[CHANNEL_NAME_SIZE], bool json)
{
    uint8_t body[2 + CHANNEL_NAME_SIZE] = { settings[SET_NAME].command, (uint8_t)channel };
    memcpy(body + 2, target, CHANNEL_NAME_SIZE);
    if (!write_ack(session, SET_NAME, channel, body))
        return 1;

    uint8_t actual[CHANNEL_NAME_SIZE];
    const char *error = query_name(session, channel, actual);
    if (error != NULL) {
        fprintf(stderr, "%s Name: DSP ACK received. The readback failed (%s).\n", channels[channel], error);
        return 1;
    }
    if (memcmp(actual, target, sizeof(actual)) != 0) {
        fprintf(stderr, "%s Name: DSP ACK received. The readback returned different raw values.\n",
                channels[channel]);
        return 1;
    }
    char name[CHANNEL_NAME_SIZE + 1];
    decode_name(name, actual, sizeof(actual));
    if (json) {
        start_write_readback(channel, "name");
        print_json_string(name);
        puts("}}");
    } else {
        printf("%s Name %s (ACK and readback confirmed)\n", channels[channel], name);
    }
    return 0;
}

static void print_setting_readback(enum mode mode, unsigned channel, unsigned value)
{
    if (mode == SET_MUTE) {
        start_write_readback(channel, "muted");
        fputs(value ? "true" : "false", stdout);
    } else if (mode == SET_DELAY) {
        start_write_readback(channel, "delay_ms");
        write_delay_ms(stdout, value, DELAY_STEPS_PER_MS, true);
    } else if (mode == SET_PHASE) {
        start_write_readback(channel, "phase");
        print_json_string(phase_state(value));
    } else {
        start_write_readback(channel, "gain_db");
        printf("%.1f", gain_db(value));
    }
    puts("}}");
}

static void print_setting_confirmation(enum mode mode, unsigned channel, unsigned input, unsigned actual, bool json)
{
    if (json)
        print_setting_readback(mode, channel, actual);
    else if (mode == SET_MUTE)
        printf("%s Mute %s (ACK and readback confirmed)\n", channels[channel], mute_state(actual));
    else if (mode == SET_DELAY) {
        printf("%s Delay ", channels[channel]);
        write_delay_ms(stdout, actual, DELAY_STEPS_PER_MS, false);
        puts(" ms (ACK and readback confirmed)");
    } else if (mode == SET_PHASE)
        printf("%s Phase %s (ACK and readback confirmed)\n", channels[channel], phase_state(actual));
    else if (mode == SET_FIR_MODE)
        printf("%s FIR/IIR %s (ACK and readback confirmed)\n", channels[channel], fir_mode_names[actual]);
    else if (mode == SET_ROUTE) {
        printf("%s Route ", channels[channel]);
        print_route(actual);
        puts(" (ACK and readback confirmed)");
    } else if (mode == SET_MATRIX_GAIN)
        printf("%s %s Matrix-Gain %.1f dB (ACK and readback confirmed)\n",
               channels[channel], channels[input], gain_db(actual));
    else
        printf("%s Gain %.1f dB (ACK and readback confirmed)\n", channels[channel], gain_db(actual));
}

static const char *query_compact_scalar_word(struct session *session, const struct compact_dsp_profile *compact,
                                             unsigned address, unsigned last_link_channel, unsigned *value)
{
    unsigned block = address / BLOCK_DATA_SIZE;
    // The last link query may already have fetched the target word.
    if (block != compact_link_address(last_link_channel) / BLOCK_DATA_SIZE) {
        const char *error = query_compact_block(session, (uint8_t)block, compact);
        if (error != NULL)
            return error;
    }
    *value = read_u16(session->response + HEADER_SIZE + 2 + address % BLOCK_DATA_SIZE);
    return NULL;
}

int write_compact_scalar(struct session *session, const struct compact_dsp_profile *compact,
                         enum mode mode, unsigned channel, unsigned target, bool json)
{
    bool input = channel < OUT_1;
    unsigned first = input ? IN_A : OUT_1;
    unsigned count = input ? COMPACT_INPUT_COUNT : compact->output_count;
    unsigned index = channel - first;
    if (index >= count) {
        fputs("Scalar writes require a physical channel on this DSP.\n", stderr);
        return 2;
    }
    const char *name = settings[mode].name;
    uint16_t links[OUTPUT_COUNT], actual_links[OUTPUT_COUNT];
    const char *error = query_compact_links(session, compact, first, count, links);
    if (error != NULL) {
        fprintf(stderr, "%s %s: could not verify channel links (%s).\n", channels[channel], name, error);
        return 1;
    }
    if (!compact_link_bank_valid(links, count) || !compact_channel_independent(links, count, index)) {
        fprintf(stderr, "%s %s: writes require a confirmed independent channel.\n", channels[channel], name);
        return COMPACT_CHANNEL_LINKED;
    }

    unsigned address = compact_gain_address(channel);
    if (mode == SET_MUTE)
        address = compact_mute_address(compact, input);
    else if (mode == SET_DELAY)
        address += DELAY_OFFSET;
    unsigned last_link_channel = first + count - 1;
    unsigned previous;
    error = query_compact_scalar_word(session, compact, address, last_link_channel, &previous);
    if (error != NULL) {
        fprintf(stderr, "%s %s: could not read the previous setting (%s).\n", channels[channel], name, error);
        return 1;
    }
    if (mode != SET_MUTE && !check_raw(channel, mode, previous, mode == SET_GAIN ? GAIN_RAW_MAX : DELAY_RAW_MAX))
        return 1;

    unsigned bit = 1u << index;
    unsigned expected = mode == SET_MUTE ? (previous & ~bit) | (target ? bit : 0) : target;
    uint8_t body[4] = {settings[mode].command, (uint8_t)(input ? index : COMPACT_INPUT_COUNT + index)};
    write_u16(body + 2, target);
    if (!write_ack(session, mode, channel, body))
        return 1;

    unsigned actual;
    error = query_compact_links(session, compact, first, count, actual_links);
    if (error == NULL)
        error = query_compact_scalar_word(session, compact, address, last_link_channel, &actual);
    if (error != NULL) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback failed (%s).\n", channels[channel], name, error);
        return 1;
    }
    if (actual != expected || memcmp(links, actual_links, count * sizeof(links[0])) != 0) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback did not confirm the setting and links.\n",
                channels[channel], name);
        return 1;
    }
    print_setting_confirmation(mode, channel, 0, target, json);
    return 0;
}

int write_matrix(struct session *session, const struct compact_dsp_profile *compact,
                 enum mode mode, unsigned channel, unsigned input, unsigned target)
{
    unsigned outputs = compact ? compact->output_count : OUTPUT_COUNT;
    unsigned inputs = compact ? COMPACT_INPUT_COUNT : IN_D + 1;
    if (channel < OUT_1 || channel - OUT_1 >= outputs) {
        fputs("Matrix writes require a physical output on this DSP.\n", stderr);
        return 2;
    }
    bool route = mode == SET_ROUTE;
    if (route ? target >= (1u << inputs) : input >= inputs || target > MATRIX_GAIN_RAW_MAX) {
        fputs("Matrix writes require physical inputs and a valid value.\n", stderr);
        return 2;
    }
    const char *name = settings[mode].name;
    uint16_t links[OUTPUT_COUNT], after_links[OUTPUT_COUNT];
    const char *error = compact ? query_compact_links(session, compact, OUT_1, outputs, links) : NULL;
    uint8_t before[MATRIX_ROW_SIZE], after[MATRIX_ROW_SIZE];
    if (session->loan && session->loan->fader_guard) {
        unsigned address = channel_name_address(channel, false, NULL) + CHANNEL_NAME_SIZE;
        int check = verify_fader_channel(session, channel, address, before, MATRIX_ROW_SIZE);
        if (check)
            return check;
        unsigned bit = 1u << session->loan->fader_guard->selector;
        if (route && ((read_u16(before) ^ target) & ~bit))
            return FADER_CONTEXT_CHANGED;
    } else {
        if (error == NULL)
            error = query_matrix_row(session, compact, false, channel, before);
        if (error != NULL) {
            fprintf(stderr, "%s %s: could not read the previous matrix state (%s).\n", channels[channel], name, error);
            return 1;
        }
        if (session->loan && session->loan->reviewed) {
            unsigned address = channel_name_address(channel, false, NULL) + CHANNEL_NAME_SIZE;
            if (memcmp(before, session->loan->reviewed->config + address, MATRIX_ROW_SIZE) != 0)
                return MATRIX_ROW_CHANGED;
        }
    }
    if (!valid_matrix_row(channel, before, inputs))
        return MATRIX_SETTINGS_UNSUPPORTED;

    unsigned selector = inputs + channel - OUT_1;
    uint8_t body[5] = {settings[mode].command, (uint8_t)selector, (uint8_t)(route ? target : input)};
    if (!route)
        write_u16(body + 3, target);
    if (!write_ack(session, mode, channel, body))
        return 1;

    if (compact)
        error = query_compact_links(session, compact, OUT_1, outputs, after_links);
    if (error == NULL)
        error = query_matrix_row(session, compact, false, channel, after);
    if (error != NULL) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback failed (%s).\n", channels[channel], name, error);
        return 1;
    }
    write_u16(before + (route ? 0 : 2 + 2 * input), target);
    if (memcmp(before, after, 2 + 2 * inputs) != 0 ||
        (compact && memcmp(links, after_links, outputs * sizeof(links[0])) != 0)) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback did not confirm the matrix state.\n",
                channels[channel], name);
        return 1;
    }
    print_setting_confirmation(mode, channel, input, target, false);
    return 0;
}

int verify_fader_channel(struct session *session, unsigned channel, unsigned address,
                         uint8_t *record, unsigned size)
{
    unsigned first = channel < OUT_1 ? IN_A : OUT_1;
    unsigned count = channel < OUT_1 ? OUT_1 : OUTPUT_COUNT;
    uint16_t links[OUTPUT_COUNT];
    if (query_link_bank(session, false, first, count, links))
        return 1;
    if (!compact_link_bank_valid(links, count) || !compact_channel_independent(links, count, channel - first))
        return COMPACT_CHANNEL_LINKED;
    if (query_record(session, address, record, size))
        return 1;
    if (memcmp(record, session->loan->reviewed->config + address, size) != 0)
        return FADER_CONTEXT_CHANGED;
    return 0;
}

int write_setting(struct session *session, enum mode mode, unsigned channel, unsigned target, bool json)
{
    struct block_location location = fir_gain[channel];
    if (mode == SET_MUTE) {
        location.block = MUTE_BLOCK;
        location.offset = channel < OUT_1 ? MUTE_INPUTS_OFFSET : MUTE_OUTPUTS_OFFSET;
    } else if (mode == SET_DELAY) {
        if (channel == IN_A)
            location.block = IN_A_DELAY_BLOCK;
        location.offset = delay_offset(channel);
    } else if (mode == SET_PHASE) {
        location.offset += PHASE_OFFSET;
    } else if (mode == SET_FIR_MODE) {
        location = fir_mode_location(channel);
    }
    uint8_t previous[2];
    if (session->loan && session->loan->fader_guard) {
        int check = verify_fader_channel(session, channel, location.block * BLOCK_DATA_SIZE + location.offset,
                                         previous, sizeof(previous));
        if (check)
            return check;
    } else if (mode == SET_GAIN && session->loan && session->loan->require_independent_gain) {
        uint16_t links[OUTPUT_COUNT];
        if (query_link_bank(session, false, OUT_1, OUTPUT_COUNT, links))
            return 1;
        if (!compact_link_bank_valid(links, OUTPUT_COUNT) ||
            !compact_channel_independent(links, OUTPUT_COUNT, channel - OUT_1))
            return COMPACT_CHANNEL_LINKED;
    }
    uint8_t body[4] = { settings[mode].command, (uint8_t)channel };
    write_u16(body + 2, target);
    const char *parameter = settings[mode].name;
    if (!write_ack(session, mode, channel, body))
        return 1;

    const char *error = query_block(session, location.block);
    if (error != NULL) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback failed (%s).\n",
                channels[channel], parameter, error);
        return 1;
    }

    const uint8_t *data = session->response + HEADER_SIZE + 2;
    unsigned actual;
    if (mode == SET_MUTE)
        actual = mute_raw(data, channel);
    else if (mode == SET_FIR_MODE)
        actual = data[location.offset];
    else
        actual = read_u16(data + location.offset);
    if (mode == SET_MUTE && session->loan && session->loan->fader_guard) {
        unsigned bit = 1u << (channel < OUT_1 ? channel : channel - OUT_1);
        unsigned expected = (read_u16(previous) & ~bit) | (target ? bit : 0);
        if (read_u16(data + location.offset) != expected)
            return 1;
    }
    if (actual != target) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback returned raw value %u, expected %u.\n",
                channels[channel], parameter, actual, target);
        return 1;
    }

    print_setting_confirmation(mode, channel, 0, actual, json);
    return 0;
}
