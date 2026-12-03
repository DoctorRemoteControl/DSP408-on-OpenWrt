#include "dsp408-broker.h"
#include "dsp408-cache.h"

#include <float.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

static const char *const peq_types[] = {
    "peak", "low-shelf", "high-shelf", "lp6", "lp12", "hp6", "hp12", "allpass1", "allpass2"
};

enum { FIR_BYPASS = 0 };
static const unsigned fir_first_tap[CHANNEL_COUNT] = {
    [IN_A] = 0, [IN_B] = 2048, [OUT_8] = 15360,
};

static const char *const fir_types[] = {
    "bypass", "lowpass", "highpass", "bandpass", "external"
};

static const char *const fir_windows[] = {
    "rect", "0x01", "0x02", "hamming", "blackman", "sine", "sinc", "nuttall", "kaiser",
    "blackman-nuttall", "blackman-harris"
};

enum { FREQUENCY_REFERENCE_RAW = 170 };
static const double frequency_reference_hz = 1000.0, frequency_step = 1.023373891996775;
// Accept the rounded lower readback and the editor's displayed 20.16 kHz upper limit.
static const double frequency_min_hz = 19.686266, frequency_max_hz = 20160.0;
static const double peq_min_q = 0.4, peq_max_q = 128.0;

static const double peq_q_step = 1.0596;

static const char *const crossover_passes[] = { "HP", "LP" };
static const char *const crossover_modes[] = {
    "bypass", "bw6", "bs6", "bw12", "bs12", "lr12", "bw18", "bs18", "bw24", "bs24", "lr24",
    "bw30", "bs30", "bw36", "bs36", "lr36", "bw42", "bs42", "bw48", "bs48", "lr48"
};
enum { CROSSOVER_MODE_COUNT = sizeof(crossover_modes) / sizeof(crossover_modes[0]), CROSSOVER_EDITOR_Q_MAX = 36 };

double frequency_hz(unsigned raw)
{
    return frequency_reference_hz * pow(frequency_step, (double)raw - FREQUENCY_REFERENCE_RAW);
}

static unsigned peq_band_count(unsigned channel)
{
    return channel < OUT_1 ? PEQ_INPUT_BANDS : PEQ_OUTPUT_BANDS;
}

static struct peq_band peq_band_from_record(const uint8_t *record, bool bypass)
{
    return (struct peq_band) {
        .gain = read_u16(record), .frequency = read_u16(record + 2),
        .q = record[4], .type = record[5], .bypass = bypass
    };
}

static const char *decode_peq_bands(const uint8_t *records, unsigned first_band, unsigned count,
                                    unsigned mask, struct peq_band *bands)
{
    for (unsigned i = 0; i < count; i++) {
        const uint8_t *record = records + i * PEQ_RECORD_SIZE;
        struct peq_band state = peq_band_from_record(record, (mask & (1u << (first_band + i))) != 0);
        if (state.gain > PEQ_GAIN_RAW_MAX || state.frequency > FREQUENCY_RAW_MAX ||
            state.q > PEQ_Q_RAW_MAX || state.type >= sizeof(peq_types) / sizeof(peq_types[0]))
            return "invalid raw PEQ value";
        if (bands)
            bands[i] = state;
    }
    return NULL;
}

static unsigned fir_peq_base(unsigned channel)
{
    return channel < OUT_1 ? 80 + INPUT_RECORD_STRIDE * channel : 604 + FIR_OUTPUT_RECORD_STRIDE * (channel - OUT_1);
}

static const char *query_peq(struct session *session, unsigned channel, unsigned first_band,
                             unsigned count, struct peq_band *bands)
{
    // Absolute byte offsets in DspLib-408-fir.json, across 50-byte block payloads.
    unsigned address = fir_peq_base(channel) + PEQ_RECORD_SIZE * first_band;
    unsigned mask_address = 1436 + 2 * channel;
    const uint8_t *data = session->response + HEADER_SIZE + 2;
    uint8_t records[PEQ_OUTPUT_BANDS * PEQ_RECORD_SIZE];
    const char *error = query_record(session, address, records, count * PEQ_RECORD_SIZE);
    if (error != NULL)
        return error;
    error = query_block(session, (uint8_t)(mask_address / BLOCK_DATA_SIZE));
    if (error != NULL)
        return error;
    // Both bytes are in one block. Output band 9 uses bit 0 of the high byte.
    unsigned mask = read_u16(data + mask_address % BLOCK_DATA_SIZE);
    return decode_peq_bands(records, first_band, count, mask, bands);
}

struct compact_peq_state {
    uint8_t records[PEQ_OUTPUT_BANDS * PEQ_RECORD_SIZE];
    uint8_t band_masks[2 * (COMPACT_INPUT_COUNT + OUTPUT_COUNT)];
    uint8_t global_masks[4];
};

static bool compact_peq_channel(const struct compact_dsp_profile *compact, unsigned channel)
{
    return channel < COMPACT_INPUT_COUNT || (channel >= OUT_1 && channel < OUT_1 + compact->output_count);
}

static unsigned compact_peq_selector(unsigned channel)
{
    return channel < OUT_1 ? channel : COMPACT_INPUT_COUNT + channel - OUT_1;
}

static const char *query_compact_peq(struct session *session, const struct compact_dsp_profile *compact,
                                     unsigned channel, struct compact_peq_state *state)
{
    unsigned address = channel < OUT_1 ? 94 + 140 * channel : 316 + 100 * (channel - OUT_1);
    const char *error = query_compact_record(session, compact, address, state->records,
                                             peq_band_count(channel) * PEQ_RECORD_SIZE);
    if (error != NULL)
        return error;
    error = query_compact_block(session, (uint8_t)(compact->block_count - 1), compact);
    if (error != NULL)
        return error;
    const uint8_t *data = session->response + HEADER_SIZE + 2;
    // The last block begins with individual masks. The global masks precede its final word.
    memcpy(state->band_masks, data, 2 * (COMPACT_INPUT_COUNT + compact->output_count));
    memcpy(state->global_masks, data + compact->final_block_size - 6, sizeof(state->global_masks));
    return NULL;
}

double peq_q(unsigned raw)
{
    if (raw > PEQ_Q_RAW_MAX)
        return NAN;
    // Match the original editor's quantized Q labels.
    unsigned scale = raw <= 20 ? 100 : raw <= 61 ? 10 : 1;
    return round(scale * exp2(((double)raw - 16) / 12)) / scale;
}

static void print_peq(unsigned channel, unsigned band, const struct peq_band *state, const char *suffix)
{
    printf("%s PEQ%u Frequency %.2f Hz Q %.3f Gain %.1f dB Type %s Bypass %s%s\n",
           channels[channel], band + 1, frequency_hz(state->frequency), peq_q(state->q),
           state->gain / 10.0 + PEQ_GAIN_MIN,
           peq_types[state->type], state->bypass ? "on" : "off", suffix);
}

static void print_peq_band_json(unsigned band, const struct peq_band *state)
{
    printf("%s{\"band\":%u,\"frequency_hz\":%.6f,\"q\":%.6f,\"gain_db\":%.1f,\"type\":\"%s\",\"bypass\":%s}",
           band == 0 ? "" : ",", band + 1, frequency_hz(state->frequency), peq_q(state->q),
           state->gain / 10.0 + PEQ_GAIN_MIN, peq_types[state->type], state->bypass ? "true" : "false");
}

#ifdef DSP408_ENABLE_USB
static void print_mini_peq_value(double value, unsigned raw, int precision, const char *unit, bool json)
{
    if (isfinite(value))
        printf("%.*f%s", precision, value, json ? "" : unit);
    else if (json)
        fputs("null", stdout);
    else
        printf("unknown (raw %u)", raw);
}

static void print_mini_peq_band(unsigned channel, unsigned band, const struct peq_band *state, bool json)
{
    static const char *const types[] = {
        "peak", "low-shelf", "high-shelf", "lp12", "hp12", "allpass1", "allpass2"
    };
    bool type_known = state->type < sizeof(types) / sizeof(types[0]);
    const char *type = type_known ? types[state->type] : "unknown";
    double frequency = state->frequency <= FREQUENCY_RAW_MAX ? frequency_hz(state->frequency) : NAN;
    double gain = state->gain <= PEQ_GAIN_RAW_MAX ? state->gain / 10.0 + PEQ_GAIN_MIN : NAN;

    if (json)
        printf("%s{\"band\":%u,\"frequency_hz\":", band == 0 ? "" : ",", band + 1);
    else
        printf("%s PEQ%u Frequency ", channels[channel], band + 1);
    print_mini_peq_value(frequency, state->frequency, json ? 6 : 2, " Hz", json);
    fputs(json ? ",\"q\":" : " Q ", stdout);
    print_mini_peq_value(peq_q(state->q), state->q, 2, "", json);
    fputs(json ? ",\"gain_db\":" : " Gain ", stdout);
    print_mini_peq_value(gain, state->gain, 1, " dB", json);

    if (json) {
        printf(",\"type\":\"%s\",\"bypass\":%s,\"gain_raw\":%u,\"frequency_raw\":%u,\"q_raw\":%u,\"type_raw\":%u}",
               type, state->bypass ? "true" : "false", state->gain, state->frequency, state->q, state->type);
    } else {
        printf(" Type %s", type);
        if (!type_known)
            printf(" (raw %u)", state->type);
        printf(" Bypass %s\n", state->bypass ? "on" : "off");
    }
}

static int read_mini_peq(struct session *session, const char *name, unsigned channel, bool json)
{
    enum { MINI_PEQ_COUNT = 7, MINI_PEQ_ADDRESS = 128, MINI_PEQ_BAND_MASK = 412, MINI_PEQ_GLOBAL_MASK = 428 };
    if (channel < OUT_1 || channel >= OUT_1 + MINI_OUTPUT_COUNT) {
        fputs("Mini parametric EQ requires Out1 through Out4.\n", stderr);
        return 2;
    }
    unsigned output = channel - OUT_1;
    uint8_t records[MINI_PEQ_COUNT * PEQ_RECORD_SIZE];
    uint8_t masks[MINI_PEQ_GLOBAL_MASK - MINI_PEQ_BAND_MASK + 2];
    const char *error = query_mini_record(session, MINI_PEQ_ADDRESS + MINI_OUTPUT_STRIDE * output,
                                          records, sizeof(records));
    if (error == NULL)
        error = query_mini_record(session, MINI_PEQ_BAND_MASK, masks, sizeof(masks));
    if (error != NULL) {
        fprintf(stderr, "%s PEQ: %s\n", channels[channel], error);
        return 1;
    }
    unsigned band_mask = read_u16(masks + 2 * output);
    unsigned output_mask = read_u16(masks + MINI_PEQ_GLOBAL_MASK - MINI_PEQ_BAND_MASK);
    bool global_bypass = (output_mask & (1u << output)) != 0;
    if (json)
        printf("{\"firmware\":\"%s\",\"channel\":\"%s\",\"global_bypass\":%s,\"bands\":[",
               name, channels[channel], global_bypass ? "true" : "false");
    else
        printf("DSP: %s\n", name);
    for (unsigned band = 0; band < MINI_PEQ_COUNT; band++) {
        struct peq_band state = peq_band_from_record(records + PEQ_RECORD_SIZE * band, (band_mask & (1u << band)) != 0);
        print_mini_peq_band(channel, band, &state, json);
    }
    if (json)
        puts("]}");
    else
        printf("%s Global EQ bypass %s\n", channels[channel], global_bypass ? "on" : "off");
    return 0;
}
#endif

int read_peq(struct session *session, const char *name, unsigned channel, bool json)
{
#ifdef DSP408_ENABLE_USB
    if (session->usb && mini_firmware_for(name))
        return read_mini_peq(session, name, channel, json);
#endif
    struct peq_band bands[PEQ_OUTPUT_BANDS];
    unsigned count = peq_band_count(channel);
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    bool global_bypass = false;
    const char *error;
    if (compact) {
        if (!compact_peq_channel(compact, channel)) {
            fputs("Parametric EQ requires a physical channel on this DSP.\n", stderr);
            return 2;
        }
        struct compact_peq_state state;
        error = query_compact_peq(session, compact, channel, &state);
        if (error == NULL) {
            unsigned mask = read_u16(state.band_masks + 2 * compact_peq_selector(channel));
            bool input = channel < OUT_1;
            unsigned global_mask = read_u16(state.global_masks + (input ? 0 : 2));
            global_bypass = (global_mask & (1u << (input ? channel : channel - OUT_1))) != 0;
            error = decode_peq_bands(state.records, 0, count, mask, bands);
        }
    } else {
        error = query_peq(session, channel, 0, count, bands);
    }
    if (error != NULL) {
        fprintf(stderr, "%s PEQ: %s\n", channels[channel], error);
        return 1;
    }
    if (json) {
        printf("{\"firmware\":\"%s\",\"channel\":\"%s\"", name, channels[channel]);
        if (compact)
            printf(",\"global_bypass\":%s", global_bypass ? "true" : "false");
        fputs(",\"bands\":[", stdout);
        for (unsigned band = 0; band < count; band++)
            print_peq_band_json(band, &bands[band]);
        puts("]}");
    } else {
        printf("DSP: %s\n", name);
        for (unsigned band = 0; band < count; band++)
            print_peq(channel, band, &bands[band], "");
        if (compact)
            printf("%s Global EQ bypass %s\n", channels[channel], global_bypass ? "on" : "off");
    }
    return 0;
}

static const char *query_crossover(struct session *session, unsigned channel, struct crossover *passes)
{
    // The active HP/LP modes and hidden Q selectors follow the two frequencies.
    uint8_t record[CROSSOVER_RECORD_SIZE];
    const char *error = query_record(session, 588 + 108 * (channel - OUT_1), record, sizeof(record));
    if (error != NULL)
        return error;
    for (unsigned pass = 0; pass < CROSSOVER_PASS_COUNT; pass++) {
        passes[pass] = (struct crossover) {
            .frequency = read_u16(record + 2 * pass), .mode = record[4 + pass],
            .q_raw = record[6 + pass]
        };
    }
    return NULL;
}

enum { CLASSIC_CROSSOVER_RECORD_SIZE = 6, MINI_CROSSOVER_MODE_MAX = 10 };

static void decode_crossover_pair(const uint8_t *record, struct crossover *passes)
{
    for (unsigned pass = 0; pass < CROSSOVER_PASS_COUNT; pass++) {
        passes[pass] = (struct crossover) {
            .frequency = read_u16(record + 2 * pass), .mode = record[4 + pass]
        };
    }
}

static const char *query_mini_crossover(struct session *session, unsigned channel, struct crossover *passes)
{
    uint8_t record[CLASSIC_CROSSOVER_RECORD_SIZE];
    const char *error = query_mini_record(session, 122 + MINI_OUTPUT_STRIDE * (channel - OUT_1),
                                          record, sizeof(record));
    if (error == NULL)
        decode_crossover_pair(record, passes);
    return error;
}

static unsigned compact_crossover_address(unsigned channel)
{
    return channel < OUT_1 ? 142 + CLASSIC_INPUT_RECORD_STRIDE * channel
                           : 310 + COMPACT_OUTPUT_RECORD_STRIDE * (channel - OUT_1);
}

static const char *query_v0104_crossover(struct session *session, unsigned channel,
                                         const struct compact_dsp_profile *compact, struct crossover *passes)
{
    // The classic records end the filter pair with two active mode bytes.
    uint8_t record[CLASSIC_CROSSOVER_RECORD_SIZE];
    const char *error;
    if (compact) {
        unsigned address = compact_crossover_address(channel);
        // A compact filter pair always fits in one block.
        error = query_compact_block(session, (uint8_t)(address / BLOCK_DATA_SIZE), compact);
        if (error == NULL)
            memcpy(record, session->response + HEADER_SIZE + 2 + address % BLOCK_DATA_SIZE, sizeof(record));
    } else {
        unsigned address = channel < OUT_1 ? 142 + CLASSIC_INPUT_RECORD_STRIDE * channel
                                           : 594 + V0104_OUTPUT_RECORD_STRIDE * (channel - OUT_1);
        error = query_v0104_record(session, address, record, sizeof(record));
    }
    if (error != NULL)
        return error;
    decode_crossover_pair(record, passes);
    return NULL;
}

static bool valid_crossover_settings(unsigned channel, const struct crossover *passes)
{
    for (unsigned pass = 0; pass < CROSSOVER_PASS_COUNT; pass++) {
        if (passes[pass].frequency > FREQUENCY_RAW_MAX || passes[pass].mode >= CROSSOVER_MODE_COUNT) {
            fprintf(stderr, "%s %s: invalid raw crossover value\n", channels[channel], crossover_passes[pass]);
            return false;
        }
    }
    return true;
}

static bool can_write_crossover(unsigned channel, unsigned pass, const struct crossover *passes)
{
    if (!valid_crossover_settings(channel, passes))
        return false;
    if (passes[pass].q_raw <= CROSSOVER_EDITOR_Q_MAX)
        return true;
    fprintf(stderr, "%s %s: stored Q index %u is outside the editor range 0..%u.\n",
            channels[channel], crossover_passes[pass], passes[pass].q_raw, CROSSOVER_EDITOR_Q_MAX);
    return false;
}

static void print_crossover(unsigned channel, unsigned pass, const struct crossover *state, const char *suffix)
{
    printf("%s %s Frequency %.2f Hz Mode %s%s\n", channels[channel], crossover_passes[pass],
           frequency_hz(state->frequency), crossover_modes[state->mode], suffix);
}

static void print_crossover_channel_json(unsigned channel, const struct crossover *passes)
{
    const struct crossover hp = passes[CROSSOVER_HP], lp = passes[CROSSOVER_LP];
    printf("{\"channel\":\"%s\",\"hp\":{\"frequency_hz\":%.2f,\"mode\":\"%s\"},"
           "\"lp\":{\"frequency_hz\":%.2f,\"mode\":\"%s\"}}",
           channels[channel], frequency_hz(hp.frequency), crossover_modes[hp.mode],
           frequency_hz(lp.frequency), crossover_modes[lp.mode]);
}

static void print_mini_crossover(unsigned channel, unsigned pass, const struct crossover *state, bool json)
{
    bool frequency_known = state->frequency <= FREQUENCY_RAW_MAX;
    bool mode_known = state->mode <= MINI_CROSSOVER_MODE_MAX;
    const char *mode = mode_known ? crossover_modes[state->mode] : "unknown";
    if (json) {
        printf("{\"frequency_raw\":%u,\"mode_raw\":%u,\"mode\":\"%s\",\"frequency_hz\":",
               state->frequency, state->mode, mode);
        if (frequency_known)
            printf("%.2f}", frequency_hz(state->frequency));
        else
            fputs("null}", stdout);
        return;
    }
    printf("%s %s Frequency ", channels[channel], crossover_passes[pass]);
    if (frequency_known)
        printf("%.2f Hz", frequency_hz(state->frequency));
    else
        printf("unknown (raw %u)", state->frequency);
    printf(" Mode %s", mode);
    if (!mode_known)
        printf(" (raw %u)", state->mode);
    putchar('\n');
}

void print_link_bank(unsigned first, unsigned count, const uint16_t *links);

static void cached_output_links(const uint8_t *config, uint16_t links[OUTPUT_COUNT])
{
    for (unsigned index = 0; index < OUTPUT_COUNT; index++)
        links[index] = read_u16(config + 674 + FIR_OUTPUT_RECORD_STRIDE * index);
}

bool cached_output_independent(const uint8_t *config, unsigned channel)
{
    uint16_t links[OUTPUT_COUNT];
    cached_output_links(config, links);
    return channel >= OUT_1 && channel < CHANNEL_COUNT && compact_link_bank_valid(links, OUTPUT_COUNT) &&
           compact_channel_independent(links, OUTPUT_COUNT, channel - OUT_1);
}

int read_crossovers(struct session *session, const char *name, bool json)
{
    struct crossover state[CHANNEL_COUNT][CROSSOVER_PASS_COUNT];
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    bool classic = compact || strcasecmp(name, dsp408_v0104_firmware) == 0 || strcmp(name, dsp408_v0104p_firmware) == 0;
    bool mini = false;
#ifdef DSP408_ENABLE_USB
    mini = session->usb && mini_firmware_for(name) != NULL;
#endif
    unsigned input_count = compact ? COMPACT_INPUT_COUNT : classic ? OUT_1 : 0;
    unsigned output_count = mini ? MINI_OUTPUT_COUNT : compact ? compact->output_count : OUTPUT_COUNT;
    for (unsigned index = 0; index < input_count + output_count; index++) {
        unsigned channel = index < input_count ? index : OUT_1 + index - input_count;
        struct crossover *passes = state[channel];
        const char *error = mini ? query_mini_crossover(session, channel, passes)
                          : classic ? query_v0104_crossover(session, channel, compact, passes)
                                    : query_crossover(session, channel, passes);
        if (error != NULL) {
            fprintf(stderr, "%s Crossover: %s\n", channels[channel], error);
            return 1;
        }
        if (!mini && !valid_crossover_settings(channel, passes))
            return 1;
    }
    if (json)
        printf("{\"firmware\":\"%s\",\"%s\":[", name, classic ? "inputs" : "outputs");
    else
        printf("DSP: %s\n", name);
    for (unsigned index = 0; index < input_count + output_count; index++) {
        unsigned channel = index < input_count ? index : OUT_1 + index - input_count;
        const struct crossover *passes = state[channel];
        if (json) {
            if (classic && channel == OUT_1)
                fputs("],\"outputs\":[", stdout);
            else if (index != 0)
                putchar(',');
            if (mini) {
                printf("{\"channel\":\"%s\",\"hp\":", channels[channel]);
                print_mini_crossover(channel, CROSSOVER_HP, &passes[CROSSOVER_HP], true);
                fputs(",\"lp\":", stdout);
                print_mini_crossover(channel, CROSSOVER_LP, &passes[CROSSOVER_LP], true);
                putchar('}');
            } else {
                print_crossover_channel_json(channel, passes);
            }
        } else {
            for (unsigned pass = 0; pass < CROSSOVER_PASS_COUNT; pass++) {
                if (mini)
                    print_mini_crossover(channel, pass, &passes[pass], false);
                else
                    print_crossover(channel, pass, &passes[pass], "");
            }
        }
    }
    if (json) {
        if (session->cached_config) {
            uint16_t links[OUTPUT_COUNT];
            cached_output_links(session->cached_config, links);
            fputs("],\"output_links\":[", stdout);
            print_link_bank(OUT_1, OUTPUT_COUNT, links);
        }
        puts("]}");
    }
    return 0;
}

const char *query_fir_record(struct session *session, unsigned output, uint8_t record[FIR_RECORD_SIZE])
{
    return query_record(session, FIR_OUTPUT_RECORD_OFFSET + FIR_OUTPUT_RECORD_STRIDE * output, record, FIR_RECORD_SIZE);
}

static unsigned fir_window_tap_count(unsigned window)
{
    return window == FIR_WINDOW_LAST ? FIR_WINDOW_TAIL_TAPS : FIR_WINDOW_TAPS;
}

static int query_fir_window(struct session *session, unsigned channel, unsigned window,
                            unsigned first_slot, unsigned count, float *coefficients)
{
    _Static_assert(sizeof(float) == 4 && FLT_RADIX == 2 && FLT_MANT_DIG == 24 && FLT_MAX_EXP == 128,
                   "FIR windows require IEEE 754 binary32");
    uint8_t body[] = { READ_FIR_WINDOW, IN_A, 0, 0 };
    write_u16(body + 2, window);
    const char *error = exchange(session, body, sizeof(body), READ_FIR_WINDOW);
    if (error != NULL) {
        fprintf(stderr, "%s FIR window %u: %s\n", channels[channel], window, error);
        return 1;
    }

    const uint8_t *data = session->response + HEADER_SIZE + FIR_WINDOW_PREFIX_SIZE;
    const uint8_t *first = data + 4 * first_slot;
    unsigned empty_bytes = 0;
    while (empty_bytes < 4 * count && first[empty_bytes] == 0xff)
        empty_bytes++;
    if (empty_bytes == 4 * count) {
        fprintf(stderr, "%s FIR window %u: no readable coefficients.\n", channels[channel], window);
        return FIR_COEFFICIENTS_UNAVAILABLE;
    }
    for (unsigned tap = 0; tap < count; tap++) {
        unsigned slot = first_slot + tap;
        const uint8_t *bytes = data + 4 * slot;
        uint32_t bits = (uint32_t)read_u16(bytes) | ((uint32_t)read_u16(bytes + 2) << 16);
        if ((bits & UINT32_C(0x7f800000)) == UINT32_C(0x7f800000)) {
            fprintf(stderr, "%s FIR window %u: invalid or missing coefficient at position %u.\n",
                    channels[channel], window, slot);
            return 1;
        }
        memcpy(&coefficients[tap], &bits, sizeof(bits));
    }
    if (channel == IN_A) {
        for (unsigned i = 4 * count; i < 4 * FIR_WINDOW_TAPS; i++) {
            if (data[i] != 0xff) {
                fprintf(stderr, "InA FIR window %u: unexpected padding bytes in the last window.\n", window);
                return 1;
            }
        }
    }

    return 0;
}

int finish_fir_json(const float *coefficients, unsigned count)
{
    fputs(",\"coefficients\":[", stdout);
    for (unsigned tap = 0; tap < count; tap++) {
        if (tap != 0)
            putchar(',');
        float value = coefficients[tap];
        // Keep signed zero when a JSON reader distinguishes integers from floats.
        if (value == 0.0f && signbit(value))
            fputs("-0.0", stdout);
        else
            printf("%.9g", (double)value);
    }
    puts("]}");
    if (fflush(stdout) == EOF || ferror(stdout)) {
        fputs("FIR window: Failed to write JSON output\n", stderr);
        return 1;
    }
    return 0;
}

int read_fir_window(struct session *session, unsigned window)
{
    float coefficients[FIR_WINDOW_TAPS];
    unsigned count = fir_window_tap_count(window);
    if (query_fir_window(session, IN_A, window, 0, count, coefficients) != 0)
        return 1;

    printf("{\"channel\":\"InA\",\"window\":%u,\"first_tap\":%u", window, window * FIR_WINDOW_TAPS);
    return finish_fir_json(coefficients, count);
}

int query_fir_coefficients(struct session *session, unsigned channel, float coefficients[FIR_IMPORT_TAPS])
{
    // Selector zero reads a shared array. InB and Out8 start inside a window.
    if (!fir_import_supported(channel))
        return 1;
    unsigned first = fir_first_tap[channel];
    for (unsigned offset = 0; offset < FIR_IMPORT_TAPS;) {
        unsigned position = first + offset;
        unsigned slot = position % FIR_WINDOW_TAPS;
        unsigned count = FIR_WINDOW_TAPS - slot;
        if (count > FIR_IMPORT_TAPS - offset)
            count = FIR_IMPORT_TAPS - offset;
        int status = query_fir_window(session, channel, position / FIR_WINDOW_TAPS, slot, count, coefficients + offset);
        // A missing window after readable taps means the backup is incomplete.
        if (status != 0)
            return offset == 0 ? status : 1;
        offset += count;
    }
    return 0;
}

int read_fir_windows(struct session *session, unsigned channel)
{
    float coefficients[FIR_IMPORT_TAPS];
    if (query_fir_coefficients(session, channel, coefficients) != 0)
        return 1;

    printf("{\"channel\":\"%s\"", channels[channel]);
    return finish_fir_json(coefficients, FIR_IMPORT_TAPS);
}

int read_fir(struct session *session, const char *name, bool json)
{
    struct {
        uint8_t type, window;
        unsigned hp, lp, taps;
    } state[OUTPUT_COUNT];
    bool has_external = false;
    for (unsigned output = 0; output < OUTPUT_COUNT; output++) {
        uint8_t record[FIR_RECORD_SIZE];
        const char *error = query_fir_record(session, output, record);
        if (error == NULL) {
            unsigned type = record[0];
            state[output].type = record[0];
            state[output].window = record[1];
            state[output].hp = read_u16(record + 2);
            state[output].lp = read_u16(record + 4);
            state[output].taps = read_u16(record + 6);
            unsigned taps = state[output].taps;
            if (type == FIR_EXTERNAL) {
                has_external = true;
                if (taps > FIR_TAPS_MAX)
                    error = "invalid external filter tap count";
            } else if (type > FIR_BYPASS &&
                       (type > FIR_EXTERNAL || taps > FIR_TAP_INDEX_MAX ||
                        state[output].hp > FREQUENCY_RAW_MAX || state[output].lp > FREQUENCY_RAW_MAX)) {
                error = "invalid raw FIR value";
            }
        }
        if (error != NULL) {
            fprintf(stderr, "%s FIR: %s\n", channels[OUT_1 + output], error);
            return 1;
        }
    }

    uint8_t files[FIR_FILE_NAME_SIZE * OUTPUT_COUNT];
    if (has_external) {
        const char *error = query_record(session, FIR_FILE_NAME_OFFSET, files, sizeof(files));
        if (error != NULL) {
            fprintf(stderr, "FIR filenames: %s\n", error);
            return 1;
        }
    }

    if (json)
        printf("{\"firmware\":\"%s\",\"outputs\":[", name);
    else
        printf("DSP: %s\n", name);
    for (unsigned output = 0; output < OUTPUT_COUNT; output++) {
        unsigned type = state[output].type;
        if (json) {
            unsigned window = state[output].window;
            printf("%s{\"channel\":\"%s\",\"type\":\"%s\"", output ? "," : "",
                   channels[OUT_1 + output], fir_types[type]);
            if (type == FIR_EXTERNAL) {
                char filename[FIR_FILE_NAME_SIZE + 1];
                decode_name(filename, files + FIR_FILE_NAME_SIZE * output, FIR_FILE_NAME_SIZE);
                printf(",\"taps\":%u,\"filename\":", state[output].taps);
                print_json_string(filename);
            } else {
                printf(",\"window_raw\":%u", window);
                if (window < sizeof(fir_windows) / sizeof(fir_windows[0]))
                    printf(",\"window\":\"%s\"", fir_windows[window]);
                if (state[output].hp <= FREQUENCY_RAW_MAX)
                    printf(",\"hp_hz\":%.6f", frequency_hz(state[output].hp));
                if (state[output].lp <= FREQUENCY_RAW_MAX)
                    printf(",\"lp_hz\":%.6f", frequency_hz(state[output].lp));
                if (state[output].taps <= FIR_TAP_INDEX_MAX)
                    printf(",\"taps\":%u", FIR_TAPS_MIN + FIR_TAPS_STEP * state[output].taps);
            }
            putchar('}');
            continue;
        }
        printf("%s FIR Type %s", channels[OUT_1 + output], fir_types[type]);
        if (type == FIR_EXTERNAL) {
            char filename[FIR_FILE_NAME_SIZE + 1];
            decode_name(filename, files + FIR_FILE_NAME_SIZE * output, FIR_FILE_NAME_SIZE);
            printf(" Taps %u File %s", state[output].taps, filename);
        } else if (type != FIR_BYPASS) {
            unsigned window = state[output].window;
            const char *label = window < sizeof(fir_windows) / sizeof(fir_windows[0]) ? fir_windows[window] : NULL;
            if (label != NULL)
                printf(" Window %s", label);
            else
                printf(" Window 0x%02X", window);
            printf(" HP %.2f Hz LP %.2f Hz Taps %u", frequency_hz(state[output].hp),
                   frequency_hz(state[output].lp), FIR_TAPS_MIN + FIR_TAPS_STEP * state[output].taps);
        }
        putchar('\n');
    }
    if (json)
        puts("]}");
    return 0;
}

int write_fir_generator(struct session *session, unsigned channel, const uint8_t target[FIR_RECORD_SIZE])
{
    uint8_t body[2 + FIR_RECORD_SIZE] = { WRITE_FIR_GENERATOR, (uint8_t)channel };
    memcpy(body + 2, target, FIR_RECORD_SIZE);
    if (!write_ack(session, SET_FIR_GENERATOR, channel, body))
        return 1;

    uint8_t actual[FIR_RECORD_SIZE];
    const char *error = query_fir_record(session, channel - OUT_1, actual);
    if (error != NULL) {
        fprintf(stderr, "%s FIR-Generator: DSP ACK received. The readback failed (%s).\n",
                channels[channel], error);
        return 1;
    }
    if (memcmp(actual, target, sizeof(actual)) != 0) {
        fprintf(stderr, "%s FIR-Generator: DSP ACK received. The readback returned different raw values.\n",
                channels[channel]);
        return 1;
    }
    printf("%s FIR-Generator (ACK and readback confirmed)\n", channels[channel]);
    return 0;
}

static int print_crossover_write(unsigned channel, unsigned pass, const struct crossover *passes, bool json)
{
    if (json) {
        fputs("{\"ok\":true,\"readback\":", stdout);
        print_crossover_channel_json(channel, passes);
        puts("}");
    } else {
        print_crossover(channel, pass, &passes[pass], " (ACK and readback confirmed)");
    }
    return 0;
}

static const char *query_compact_write_pair(struct session *session, const struct compact_dsp_profile *compact,
                                            unsigned channel, unsigned last_link_channel, struct crossover *passes)
{
    unsigned address = compact_crossover_address(channel);
    if (address / BLOCK_DATA_SIZE != compact_link_address(last_link_channel) / BLOCK_DATA_SIZE)
        return query_v0104_crossover(session, channel, compact, passes);
    decode_crossover_pair(session->response + HEADER_SIZE + 2 + address % BLOCK_DATA_SIZE, passes);
    return NULL;
}

int write_compact_crossover(struct session *session, const struct compact_dsp_profile *compact,
                            unsigned channel, unsigned pass, const struct crossover *target, bool json)
{
    bool input = channel < OUT_1;
    unsigned first = input ? IN_A : OUT_1;
    unsigned count = input ? COMPACT_INPUT_COUNT : compact->output_count;
    unsigned index = channel - first;
    if (index >= count) {
        fputs("Crossover writes require a physical channel on this DSP.\n", stderr);
        return 2;
    }
    uint16_t before_links[CHANNEL_COUNT - OUT_1], actual_links[CHANNEL_COUNT - OUT_1];
    const char *error = query_compact_links(session, compact, first, count, before_links);
    if (error != NULL) {
        fprintf(stderr, "%s Crossover: could not verify channel links (%s).\n", channels[channel], error);
        return 1;
    }
    if (!compact_channel_independent(before_links, count, index)) {
        fprintf(stderr, "%s Crossover: writes require a confirmed independent channel.\n", channels[channel]);
        return CROSSOVER_CHANNEL_LINKED;
    }
    struct crossover before[CROSSOVER_PASS_COUNT], actual[CROSSOVER_PASS_COUNT];
    unsigned last_link_channel = first + count - 1;
    error = query_compact_write_pair(session, compact, channel, last_link_channel, before);
    if (error != NULL) {
        fprintf(stderr, "%s Crossover: could not read the previous filter settings (%s).\n", channels[channel], error);
        return 1;
    }
    if (!valid_crossover_settings(channel, before))
        return CROSSOVER_SETTINGS_UNSUPPORTED;

    uint8_t selector = (uint8_t)(input ? index : COMPACT_INPUT_COUNT + index);
    uint8_t body[] = {
        pass == CROSSOVER_HP ? WRITE_CROSSOVER_HP : WRITE_CROSSOVER_LP, selector, 0, 0, (uint8_t)target->mode
    };
    write_u16(body + 2, target->frequency);
    if (!write_ack_sized(session, SET_CROSSOVER, channel, body, sizeof(body)))
        return 1;

    error = query_compact_links(session, compact, first, count, actual_links);
    if (error == NULL)
        error = query_compact_write_pair(session, compact, channel, last_link_channel, actual);
    if (error != NULL) {
        fprintf(stderr, "%s Crossover: DSP ACK received. The readback failed (%s).\n", channels[channel], error);
        return 1;
    }
    before[pass] = *target;
    if (memcmp(before_links, actual_links, count * sizeof(before_links[0])) != 0) {
        fprintf(stderr, "%s Crossover: DSP ACK received. Channel links changed during readback.\n", channels[channel]);
        return 1;
    }
    for (unsigned i = 0; i < CROSSOVER_PASS_COUNT; i++) {
        if (actual[i].frequency != before[i].frequency || actual[i].mode != before[i].mode) {
            fprintf(stderr, "%s %s: DSP ACK received. The readback returned different raw values.\n",
                    channels[channel], crossover_passes[i]);
            return 1;
        }
    }
    return print_crossover_write(channel, pass, actual, json);
}

const char link_read_firmware_error[] = "Channel link reads require DSP204, DSP206 or DSP408 V0104 or V0104P, "
                                        "or FIR408 V0113P or V0115P.";

unsigned channel_link_address(unsigned channel, bool classic_v0104)
{
    if (channel < OUT_1)
        return classic_v0104 ? 154 + channel * CLASSIC_INPUT_RECORD_STRIDE : 152 + channel * INPUT_RECORD_STRIDE;
    unsigned output = channel - OUT_1;
    return classic_v0104 ? 678 + output * V0104_OUTPUT_RECORD_STRIDE : 674 + output * FIR_OUTPUT_RECORD_STRIDE;
}

const char *query_link_bank(struct session *session, bool classic_v0104,
                            unsigned first, unsigned count, uint16_t *links)
{
    for (unsigned index = 0; index < count; index++) {
        unsigned address = channel_link_address(first + index, classic_v0104);
        uint8_t raw[2];
        const char *error = classic_v0104 ? query_v0104_record(session, address, raw, sizeof(raw))
                                         : query_record(session, address, raw, sizeof(raw));
        if (error != NULL)
            return error;
        links[index] = read_u16(raw);
    }
    return NULL;
}

void print_link_bank(unsigned first, unsigned count, const uint16_t *links)
{
    bool valid = compact_link_bank_valid(links, count);
    for (unsigned index = 0; index < count; index++) {
        unsigned owner = 0, members = 0;
        const char *state = "unknown";
        if (valid) {
            unsigned bit = 1u << index;
            // A validated bank has exactly one owner for every channel, including followers with a zero word.
            while (!(links[owner] & bit))
                owner++;
            members = links[owner];
            state = members == bit ? "independent" : "linked";
        }
        printf("%s{\"channel\":\"%s\",\"state\":\"%s\",\"owner\":",
               index == 0 ? "" : ",", channels[first + index], state);
        if (members == 0 || members == (1u << index)) {
            fputs("null,\"members\":[]}", stdout);
            continue;
        }
        printf("\"%s\",\"members\":[", channels[first + owner]);
        for (unsigned member = owner; member < count; member++) {
            if (members & (1u << member))
                printf("%s\"%s\"", member == owner ? "" : ",", channels[first + member]);
        }
        fputs("]}", stdout);
    }
}

int read_channel_links(struct session *session, const char *firmware)
{
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(firmware);
    bool classic_v0104 = strcmp(firmware, dsp408_v0104_firmware) == 0 ||
                         strcmp(firmware, dsp408_v0104p_firmware) == 0;
    if (!compact && !classic_v0104 && strcmp(firmware, supported_firmware) != 0 &&
        strcmp(firmware, fir408_v0115p_firmware) != 0) {
        fprintf(stderr, "%s\n", link_read_firmware_error);
        return LINK_READ_UNSUPPORTED;
    }
    if (reset_deadline(session) != 0)
        return 1;

    uint16_t inputs[OUT_1], outputs[OUTPUT_COUNT];
    unsigned input_count = compact ? COMPACT_INPUT_COUNT : OUT_1;
    unsigned output_count = compact ? compact->output_count : OUTPUT_COUNT;
    const char *error = compact ? query_compact_links(session, compact, IN_A, input_count, inputs)
                                : query_link_bank(session, classic_v0104, IN_A, input_count, inputs);
    if (error == NULL) {
        error = compact ? query_compact_links(session, compact, OUT_1, output_count, outputs)
                        : query_link_bank(session, classic_v0104, OUT_1, output_count, outputs);
    }
    if (error != NULL) {
        fprintf(stderr, "Channel links: %s\n", error);
        return 1;
    }
    printf("{\"firmware\":\"%s\",\"inputs\":[", firmware);
    print_link_bank(IN_A, input_count, inputs);
    fputs("],\"outputs\":[", stdout);
    print_link_bank(OUT_1, output_count, outputs);
    puts("]}");
    return 0;
}

int write_crossover(struct session *session, unsigned channel, unsigned pass, const struct crossover *target,
                    bool classic_v0104, bool json)
{
    bool input = channel < OUT_1;
    unsigned first = input ? IN_A : OUT_1;
    unsigned count = input ? OUT_1 : OUTPUT_COUNT;
    uint16_t links[OUTPUT_COUNT];
    const char *error = query_link_bank(session, classic_v0104, first, count, links);
    if (error != NULL) {
        fprintf(stderr, "%s Crossover: could not verify channel links (%s).\n", channels[channel], error);
        return 1;
    }
    // A grouped channel propagates the selected pass to its peers.
    if (!compact_link_bank_valid(links, count) || !compact_channel_independent(links, count, channel - first)) {
        fprintf(stderr, "%s Crossover: writes require a confirmed independent channel.\n", channels[channel]);
        return CROSSOVER_CHANNEL_LINKED;
    }

    struct crossover before[CROSSOVER_PASS_COUNT];
    error = classic_v0104 ? query_v0104_crossover(session, channel, NULL, before)
                          : query_crossover(session, channel, before);
    if (error != NULL) {
        fprintf(stderr, "%s %s: could not read the previous crossover settings (%s).\n",
                channels[channel], crossover_passes[pass], error);
        return 1;
    }
    if (classic_v0104) {
        if (!valid_crossover_settings(channel, before))
            return CROSSOVER_SETTINGS_UNSUPPORTED;
    } else if (!can_write_crossover(channel, pass, before)) {
        return session->loan ? CROSSOVER_SETTINGS_UNSUPPORTED : 1;
    }

    uint8_t body[] = {
        pass == CROSSOVER_HP ? WRITE_CROSSOVER_HP : WRITE_CROSSOVER_LP, (uint8_t)channel,
        0, 0, (uint8_t)target->mode, before[pass].q_raw
    };
    write_u16(body + 2, target->frequency);
    unsigned size = classic_v0104 ? sizeof(body) - 1 : sizeof(body);
    if (!write_ack_sized(session, SET_CROSSOVER, channel, body, size))
        return 1;

    struct crossover actual[CROSSOVER_PASS_COUNT];
    uint16_t actual_links[OUTPUT_COUNT];
    error = query_link_bank(session, classic_v0104, first, count, actual_links);
    if (error == NULL && memcmp(links, actual_links, count * sizeof(links[0])) != 0) {
        fprintf(stderr, "%s Crossover: DSP ACK received. Channel links changed during readback.\n", channels[channel]);
        return 1;
    }
    if (error == NULL)
        error = classic_v0104 ? query_v0104_crossover(session, channel, NULL, actual)
                              : query_crossover(session, channel, actual);
    if (error != NULL) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback failed (%s).\n",
                channels[channel], crossover_passes[pass], error);
        return 1;
    }
    before[pass].frequency = target->frequency;
    before[pass].mode = target->mode;
    for (unsigned i = 0; i < CROSSOVER_PASS_COUNT; i++) {
        if (actual[i].frequency != before[i].frequency || actual[i].mode != before[i].mode ||
            actual[i].q_raw != before[i].q_raw) {
            fprintf(stderr, "%s %s: DSP ACK received. The readback returned different raw values.\n",
                    channels[channel], crossover_passes[i]);
            return 1;
        }
    }
    return print_crossover_write(channel, pass, actual, json);
}

static void encode_peq_record(uint8_t *record, const struct peq_band *target)
{
    write_u16(record, target->gain);
    write_u16(record + 2, target->frequency);
    record[4] = (uint8_t)target->q;
    record[5] = (uint8_t)target->type;
}

static bool send_peq(struct session *session, unsigned channel, unsigned selector, unsigned band,
                     const struct peq_band *target)
{
    uint8_t body[4 + PEQ_RECORD_SIZE] = {
        WRITE_PEQ, (uint8_t)selector, (uint8_t)band, [9] = target->bypass
    };
    encode_peq_record(body + 3, target);
    return write_ack(session, SET_PEQ, channel, body);
}

int write_compact_peq(struct session *session, const struct compact_dsp_profile *compact,
                      unsigned channel, unsigned band, const struct peq_band *target)
{
    if (!compact_peq_channel(compact, channel)) {
        fputs("Parametric EQ requires a physical channel on this DSP.\n", stderr);
        return 2;
    }
    unsigned bands = peq_band_count(channel);
    if (band >= bands) {
        fputs("Parametric EQ requires a valid band on the selected channel.\n", stderr);
        return 2;
    }
    bool input = channel < OUT_1;
    unsigned first = input ? IN_A : OUT_1;
    unsigned count = input ? COMPACT_INPUT_COUNT : compact->output_count;
    unsigned index = channel - first;
    unsigned selector = compact_peq_selector(channel);
    uint16_t links[OUTPUT_COUNT], actual_links[OUTPUT_COUNT];
    const char *error = query_compact_links(session, compact, first, count, links);
    if (error != NULL) {
        fprintf(stderr, "%s PEQ%u: could not verify channel links (%s).\n", channels[channel], band + 1, error);
        return 1;
    }
    if (!compact_link_bank_valid(links, count) || !compact_channel_independent(links, count, index)) {
        fprintf(stderr, "%s PEQ%u: writes require a confirmed independent channel.\n", channels[channel], band + 1);
        return COMPACT_CHANNEL_LINKED;
    }

    struct compact_peq_state before, after;
    error = query_compact_peq(session, compact, channel, &before);
    if (error == NULL)
        error = decode_peq_bands(before.records, 0, bands, read_u16(before.band_masks + 2 * selector), NULL);
    if (error != NULL) {
        fprintf(stderr, "%s PEQ%u: could not read the previous settings (%s).\n", channels[channel], band + 1, error);
        return 1;
    }
    if (!send_peq(session, channel, selector, band, target))
        return 1;

    error = query_compact_links(session, compact, first, count, actual_links);
    if (error == NULL)
        error = query_compact_peq(session, compact, channel, &after);
    if (error != NULL) {
        fprintf(stderr, "%s PEQ%u: DSP ACK received. The readback failed (%s).\n", channels[channel], band + 1, error);
        return 1;
    }
    encode_peq_record(before.records + band * PEQ_RECORD_SIZE, target);
    uint8_t *mask_bytes = before.band_masks + 2 * selector;
    unsigned bit = 1u << band;
    write_u16(mask_bytes, (read_u16(mask_bytes) & ~bit) | (target->bypass ? bit : 0));
    if (memcmp(before.records, after.records, bands * PEQ_RECORD_SIZE) != 0 ||
        memcmp(before.band_masks, after.band_masks, 2 * (COMPACT_INPUT_COUNT + compact->output_count)) != 0 ||
        memcmp(before.global_masks, after.global_masks, sizeof(before.global_masks)) != 0 ||
        memcmp(links, actual_links, count * sizeof(links[0])) != 0) {
        fprintf(stderr, "%s PEQ%u: DSP ACK received. The readback did not confirm the band, masks and links.\n",
                channels[channel], band + 1);
        return 1;
    }
    print_peq(channel, band, target, " (ACK and readback confirmed)");
    return 0;
}

int write_peq(struct session *session, unsigned channel, unsigned band, const struct peq_band *target)
{
    unsigned base = fir_peq_base(channel), address = base + band * PEQ_RECORD_SIZE;
    unsigned mask_address = 1436 + 2 * channel, bit = 1u << band;
    unsigned first = channel < OUT_1 ? IN_A : OUT_1;
    unsigned count = channel < OUT_1 ? OUT_1 : OUTPUT_COUNT;
    uint32_t band_blocks = field_blocks(base, PEQ_RECORD_SIZE * peq_band_count(channel)) |
                           field_blocks(mask_address, 2);
    uint32_t blocks = band_blocks;
    for (unsigned i = 0; i < count; i++)
        blocks |= field_blocks(channel_link_address(first + i, false), 2);

    uint8_t before[FIR_CONFIG_SIZE], after[FIR_CONFIG_SIZE];
    if (read_config_blocks(session, blocks, before, false, NULL) != 0)
        return 1;
    uint16_t links[OUTPUT_COUNT];
    for (unsigned i = 0; i < count; i++)
        links[i] = read_u16(before + channel_link_address(first + i, false));
    if (!compact_link_bank_valid(links, count) || !compact_channel_independent(links, count, channel - first)) {
        fprintf(stderr, "%s PEQ%u: writes require a confirmed independent channel.\n", channels[channel], band + 1);
        return COMPACT_CHANNEL_LINKED;
    }
    unsigned mask = read_u16(before + mask_address);
    if (decode_peq_bands(before + address, band, 1, mask, NULL) != NULL) {
        fprintf(stderr, "%s PEQ%u: stored band is outside the editor range.\n", channels[channel], band + 1);
        return PEQ_SETTINGS_UNSUPPORTED;
    }
    if (session->loan && session->loan->reviewed) {
        const uint8_t *reviewed = session->loan->reviewed->config;
        if (memcmp(before + address, reviewed + address, PEQ_RECORD_SIZE) != 0 ||
            ((mask ^ read_u16(reviewed + mask_address)) & bit)) {
            fprintf(stderr, "%s PEQ%u: reviewed band changed.\n", channels[channel], band + 1);
            return PEQ_BAND_CHANGED;
        }
    }
    if (session->loan && session->loan->fader_guard) {
        uint8_t original[PEQ_RECORD_SIZE + 1], proposed[PEQ_RECORD_SIZE + 1];
        memcpy(original, before + address, PEQ_RECORD_SIZE);
        original[PEQ_RECORD_SIZE] = (mask & bit) != 0;
        encode_peq_record(proposed, target);
        proposed[PEQ_RECORD_SIZE] = target->bypass;
        if (!mapping_siblings_match(session->loan->fader_guard, original, proposed, sizeof(original)))
            return FADER_CONTEXT_CHANGED;
    }
    if (!send_peq(session, channel, channel, band, target))
        return 1;
    if (read_config_blocks(session, blocks, after, false, NULL) != 0) {
        fprintf(stderr, "%s PEQ%u: DSP ACK received. The readback failed.\n", channels[channel], band + 1);
        return 1;
    }
    encode_peq_record(before + address, target);
    write_u16(before + mask_address, target->bypass ? mask | bit : mask & ~bit);
    for (unsigned i = 0; i < count; i++) {
        if (links[i] != read_u16(after + channel_link_address(first + i, false))) {
            fprintf(stderr, "%s PEQ%u: channel links changed during readback.\n", channels[channel], band + 1);
            return 1;
        }
    }
    for (unsigned block = 0; block < FIR_BLOCK_COUNT; block++) {
        unsigned offset = block * BLOCK_DATA_SIZE;
        if ((band_blocks & (UINT32_C(1) << block)) &&
            memcmp(before + offset, after + offset, configuration_block_size(block, false)) != 0) {
            fprintf(stderr, "%s PEQ%u: DSP ACK received. The readback returned different raw values.\n",
                    channels[channel], band + 1);
            return 1;
        }
    }
    print_peq(channel, band, target, " (ACK and readback confirmed)");
    return 0;
}

bool parse_frequency(const char *text, unsigned *raw)
{
    double frequency;
    if (!parse_decimal(text, &frequency) || !(frequency >= frequency_min_hz && frequency <= frequency_max_hz)) {
        fputs("Frequency must be a decimal number between 19.686266 and 20160 Hz.\n", stderr);
        return false;
    }
    double position = FREQUENCY_REFERENCE_RAW + log(frequency / frequency_reference_hz) / log(frequency_step);
    int truncated = (int)position;
    *raw = (unsigned)(truncated + (position - truncated > 0.5));
    return true;
}

static unsigned peq_q_raw(double q)
{
    double position = log(peq_max_q / q) / log(peq_q_step);
    char decimal[16];
    int length = snprintf(decimal, sizeof(decimal), "%.10f", position);
    // The editor uses the first fractional digit after formatting to ten places.
    return PEQ_Q_RAW_MAX - (unsigned)(position + (decimal[length - 10] >= '5'));
}

bool parse_peq(const char *const args[], unsigned channel, unsigned *band, struct peq_band *band_value)
{
    if (!parse_integer(args[1], "PEQ band", 1, peq_band_count(channel), band))
        return false;
    (*band)--;

    unsigned frequency;
    double q;
    struct db_input gain;
    if (!parse_frequency(args[2], &frequency))
        return false;
    if (!parse_decimal(args[3], &q) || !(q >= peq_min_q && q <= peq_max_q)) {
        fputs("Q must be a decimal number between 0.4 and 128.\n", stderr);
        return false;
    }
    if (!parse_db(args[4], PEQ_GAIN_MIN, PEQ_GAIN_MAX, &gain)) {
        fputs("Gain must be a decimal number between -12 and +12 dB.\n", stderr);
        return false;
    }
    unsigned type_count = sizeof(peq_types) / sizeof(peq_types[0]);
    unsigned type = 0;
    while (type < type_count && strcasecmp(args[5], peq_types[type]) != 0)
        type++;
    if (type == type_count) {
        fputs("Type must be peak, low-shelf, high-shelf, lp6, lp12, hp6, hp12, allpass1, or allpass2.\n", stderr);
        return false;
    }
    if (strcmp(args[6], "on") != 0 && strcmp(args[6], "off") != 0) {
        fputs("Bypass must be on or off.\n", stderr);
        return false;
    }

    // The editors truncate signed tenths before adding the wire bias.
    *band_value = (struct peq_band) {
        .frequency = frequency,
        .q = peq_q_raw(q),
        .gain = (unsigned)(gain.hundredths / 10 - PEQ_GAIN_MIN * 10),
        .type = type, .bypass = strcmp(args[6], "on") == 0
    };
    return true;
}

bool crossover_write_channel(unsigned channel)
{
    return channel < CHANNEL_COUNT;
}

bool parse_crossover(char *const args[], unsigned *channel, unsigned *pass, struct crossover *target)
{
    *channel = find_channel(args[0], strlen(args[0]));
    if (!crossover_write_channel(*channel)) {
        fputs("Invalid crossover channel. Use InA through InD or Out1 through Out8.\n", stderr);
        return false;
    }
    if (strcasecmp(args[1], crossover_passes[CROSSOVER_HP]) == 0)
        *pass = CROSSOVER_HP;
    else if (strcasecmp(args[1], crossover_passes[CROSSOVER_LP]) == 0)
        *pass = CROSSOVER_LP;
    else {
        fputs("Crossover filter must be hp or lp.\n", stderr);
        return false;
    }
    if (!parse_frequency(args[2], &target->frequency))
        return false;
    for (unsigned mode = 0; mode < CROSSOVER_MODE_COUNT; mode++) {
        if (strcasecmp(args[3], crossover_modes[mode]) == 0) {
            target->mode = mode;
            return true;
        }
    }
    fputs("Invalid crossover mode.\n", stderr);
    return false;
}

bool parse_fir_generator(char *const args[], unsigned *channel, uint8_t record[FIR_RECORD_SIZE])
{
    *channel = find_channel(args[0], strlen(args[0]));
    if (!setting_supports_channel(SET_FIR_GENERATOR, *channel)) {
        fputs("The FIR generator can be configured for Out1, Out2, and Out8.\n", stderr);
        return false;
    }

    unsigned type = 0;
    while (type < FIR_EXTERNAL && strcasecmp(args[1], fir_types[type]) != 0)
        type++;
    if (type == FIR_EXTERNAL) {
        fputs("FIR type must be bypass, lowpass, highpass, or bandpass.\n", stderr);
        return false;
    }

    unsigned window = 0;
    size_t window_count = sizeof(fir_windows) / sizeof(fir_windows[0]);
    while (window < window_count && strcasecmp(args[2], fir_windows[window]) != 0)
        window++;
    if (window == window_count) {
        fputs("Invalid FIR window.\n", stderr);
        return false;
    }

    unsigned hp, lp, taps;
    if (!parse_frequency(args[3], &hp) || !parse_frequency(args[4], &lp) ||
        !parse_integer(args[5], "Taps", FIR_TAPS_MIN, FIR_TAPS_MAX, &taps))
        return false;
    if ((taps - FIR_TAPS_MIN) % FIR_TAPS_STEP != 0) {
        fputs("Tap count must be a multiple of 32.\n", stderr);
        return false;
    }

    record[0] = (uint8_t)type;
    record[1] = (uint8_t)window;
    write_u16(record + 2, hp);
    write_u16(record + 4, lp);
    write_u16(record + 6, (taps - FIR_TAPS_MIN) / FIR_TAPS_STEP);
    return true;
}
