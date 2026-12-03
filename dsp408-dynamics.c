#include "dsp408-broker.h"

#include <stdio.h>
#include <string.h>

static const struct block_location fir_limiter[] = {
    {0x0d, 8},  {0x0f, 16}, {0x11, 24}, {0x13, 32},
    {0x15, 40}, {0x17, 48}, {0x1a, 6},  {0x1c, 14}
};

enum {
    CLASSIC_LIMITER_RECORD_SIZE = 8, CLASSIC_LIMITER_RATIO = 15,
    COMPACT_OUTPUT_DYNAMICS_SIZE = OUTPUT_COMPRESSOR_RECORD_SIZE + CLASSIC_LIMITER_RECORD_SIZE,
};

static struct dynamics decode_dynamics(const uint8_t *record)
{
    return (struct dynamics) {
        .ratio = read_u16(record), .attack = read_u16(record + 2),
        .release = read_u16(record + 4), .knee = read_u16(record + 6),
        .threshold = read_u16(record + 8)
    };
}

uint8_t fir408_enabled_limiters(const uint8_t *config)
{
    uint8_t mask = 0;
    for (unsigned output = 0; output < OUTPUT_COUNT; output++) {
        struct block_location location = fir_limiter[output];
        unsigned address = location.block * BLOCK_DATA_SIZE + location.offset;
        struct dynamics limiter = decode_dynamics(config + address);
        if (limiter.ratio != 0 && limiter.threshold != 2 * (DYNAMICS_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN))
            mask |= 1u << output;
    }
    return mask;
}

static bool dynamics_timing_and_threshold_in_range(const struct dynamics *state)
{
    return state->attack < DYNAMICS_ATTACK_MAX &&
           state->release >= DYNAMICS_RELEASE_MIN - 1 && state->release < DYNAMICS_RELEASE_MAX &&
           state->threshold <= 2 * (DYNAMICS_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN);
}

static const char *query_limiter(struct session *session, unsigned channel, struct dynamics *state)
{
    struct block_location location = fir_limiter[channel - OUT_1];
    uint8_t record[LIMITER_RECORD_SIZE];
    const char *error = query_record(session, location.block * BLOCK_DATA_SIZE + location.offset,
                                     record, sizeof(record));
    if (error != NULL)
        return error;
    *state = decode_dynamics(record);
    if (!dynamics_timing_and_threshold_in_range(state))
        return "invalid raw limiter value";
    return NULL;
}

static void print_output_dynamics(unsigned channel, const char *label, const struct dynamics *state, const char *suffix)
{
    printf("%s %s Threshold %.1f dB Ratio %u Attack %u ms Release %u ms Knee %u dB%s\n",
           channels[channel], label, state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, state->ratio,
           state->attack + 1, state->release + 1, state->knee, suffix);
}

static void print_dynamics_json_fields(const struct dynamics *state)
{
    printf(",\"threshold_db\":%.1f,\"ratio\":%u,\"attack_ms\":%u,\"release_ms\":%u,\"knee_db\":%u",
           state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, state->ratio,
           state->attack + 1, state->release + 1, state->knee);
}

static unsigned compact_output_dynamics_address(unsigned index)
{
    return COMPACT_OUTPUT_RATIO_ADDRESS + COMPACT_OUTPUT_RECORD_STRIDE * index;
}

static struct dynamics decode_classic_limiter(const uint8_t *record)
{
    return (struct dynamics) {
        .ratio = CLASSIC_LIMITER_RATIO, .attack = read_u16(record), .release = read_u16(record + 2),
        .knee = read_u16(record + 4), .threshold = read_u16(record + 6)
    };
}

static bool classic_dynamics_timing_and_threshold_in_range(const struct dynamics *state)
{
    return state->attack < DYNAMICS_ATTACK_MAX && state->release < DYNAMICS_RELEASE_MAX &&
           state->threshold <= 2 * (DYNAMICS_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN);
}

static const char *query_classic_output_dynamics(struct session *session, const struct compact_dsp_profile *compact,
                                                unsigned index, bool compressor, struct dynamics *state)
{
    uint8_t record[OUTPUT_COMPRESSOR_RECORD_SIZE];
    unsigned offset = compressor ? 0 : OUTPUT_COMPRESSOR_RECORD_SIZE;
    unsigned size = compressor ? OUTPUT_COMPRESSOR_RECORD_SIZE : CLASSIC_LIMITER_RECORD_SIZE;
    unsigned address = compact ? compact_output_dynamics_address(index)
                               : V0104_OUTPUT_RATIO_ADDRESS + V0104_OUTPUT_RECORD_STRIDE * index;
    const char *error = compact ? query_compact_record(session, compact, address + offset, record, size)
                                : query_v0104_record(session, address + offset, record, size);
    if (error != NULL)
        return error;
    *state = compressor ? decode_dynamics(record) : decode_classic_limiter(record);
    return classic_dynamics_timing_and_threshold_in_range(state) ? NULL : "invalid raw dynamics value";
}

#ifdef DSP408_ENABLE_USB
static void print_mini_dynamics_value(double value, unsigned raw, unsigned max, int precision,
                                      const char *unit, bool json)
{
    if (raw <= max)
        printf("%.*f%s", precision, value, json ? "" : unit);
    else if (json)
        fputs("null", stdout);
    else
        printf("unknown (raw %u)", raw);
}

static void print_mini_dynamics_bypass(unsigned raw, unsigned max, bool json)
{
    if (json)
        printf(",\"bypass\":%s", raw > max ? "null" : raw == 0 ? "true" : "false");
    else
        printf(" Bypass %s\n", raw > max ? "unknown" : raw == 0 ? "on" : "off");
}

static void print_mini_compressor(unsigned channel, const struct dynamics *state, bool json)
{
    static const char *const ratio_labels[] = {
        "1:1.0", "1:1.1", "1:1.3", "1:1.5", "1:1.7", "1:2.0", "1:2.5", "1:3.0",
        "1:3.5", "1:4.0", "1:5.0", "1:6.0", "1:8.0", "1:10", "1:20", "Limit"
    };
    unsigned threshold_max = 2 * (DYNAMICS_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN);
    const char *ratio_label = state->ratio <= DYNAMICS_RATIO_MAX ? ratio_labels[state->ratio] : "unknown";
    if (json)
        printf("%s{\"channel\":\"%s\",\"threshold_db\":", channel == OUT_1 ? "" : ",", channels[channel]);
    else
        printf("%s Output Compressor Threshold ", channels[channel]);
    print_mini_dynamics_value(state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, state->threshold,
                             threshold_max, 1, " dB", json);
    fputs(json ? ",\"attack_ms\":" : " Attack ", stdout);
    print_mini_dynamics_value(state->attack + 1, state->attack, DYNAMICS_ATTACK_MAX - 1, 0, " ms", json);
    fputs(json ? ",\"release_ms\":" : " Release ", stdout);
    print_mini_dynamics_value(state->release + 1, state->release, DYNAMICS_RELEASE_MAX - 1, 0, " ms", json);
    fputs(json ? ",\"knee_db\":" : " Knee ", stdout);
    print_mini_dynamics_value(state->knee, state->knee, DYNAMICS_KNEE_MAX, 0, " dB", json);
    if (json) {
        printf(",\"ratio\":%u,\"ratio_label\":\"%s\",\"threshold_raw\":%u,\"attack_raw\":%u,\"release_raw\":%u,\"knee_raw\":%u",
               state->ratio, ratio_label, state->threshold, state->attack, state->release, state->knee);
    } else {
        printf(" Ratio %s (raw %u)", ratio_label, state->ratio);
    }
    print_mini_dynamics_bypass(state->ratio, DYNAMICS_RATIO_MAX, json);
    if (json)
        putchar('}');
}

static int read_mini_compressors(struct session *session, const char *name, bool json)
{
    struct dynamics state[MINI_OUTPUT_COUNT];
    for (unsigned output = 0; output < MINI_OUTPUT_COUNT; output++) {
        uint8_t record[8];
        const char *error = query_mini_record(session, MINI_COMPRESSOR_ADDRESS + MINI_OUTPUT_STRIDE * output,
                                              record, sizeof(record));
        if (error != NULL) {
            fprintf(stderr, "%s Output Compressor: %s\n", channels[OUT_1 + output], error);
            return 1;
        }
        state[output] = (struct dynamics) {
            .ratio = record[0], .knee = record[1], .attack = read_u16(record + 2),
            .release = read_u16(record + 4), .threshold = read_u16(record + 6)
        };
    }
    printf(json ? "{\"firmware\":\"%s\",\"outputs\":[" : "DSP: %s\n", name);
    for (unsigned output = 0; output < MINI_OUTPUT_COUNT; output++)
        print_mini_compressor(OUT_1 + output, &state[output], json);
    if (json)
        puts("]}");
    return 0;
}
#endif

int read_output_dynamics(struct session *session, const char *name, bool compressor, bool json)
{
#ifdef DSP408_ENABLE_USB
    if (compressor && session->usb && mini_firmware_for(name))
        return read_mini_compressors(session, name, json);
#endif
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    bool classic = compact || strcmp(name, dsp408_v0104p_firmware) == 0;
    unsigned count = compact ? compact->output_count : OUTPUT_COUNT;
    const char *label = compressor ? "Output Compressor" : "Limiter";
    struct dynamics state[OUTPUT_COUNT];
    for (unsigned index = 0; index < count; index++) {
        const char *error = classic ? query_classic_output_dynamics(session, compact, index, compressor, &state[index])
                                    : query_limiter(session, OUT_1 + index, &state[index]);
        if (error != NULL) {
            fprintf(stderr, "%s %s: %s\n", channels[OUT_1 + index], label, error);
            return 1;
        }
    }

    if (json)
        printf("{\"firmware\":\"%s\",\"outputs\":[", name);
    else
        printf("DSP: %s\n", name);
    for (unsigned index = 0; index < count; index++) {
        unsigned channel = OUT_1 + index;
        if (json) {
            printf("%s{\"channel\":\"%s\"", channel == OUT_1 ? "" : ",", channels[channel]);
            print_dynamics_json_fields(&state[index]);
            putchar('}');
        } else {
            print_output_dynamics(channel, label, &state[index], "");
        }
    }
    if (json)
        puts("]}");
    return 0;
}

static struct gate decode_gate(const uint8_t *record)
{
    return (struct gate) {
        .attack = read_u16(record), .release = read_u16(record + 2),
        .hold = read_u16(record + 4), .threshold = read_u16(record + 6)
    };
}

static bool gate_in_range(const struct gate *state)
{
    // Stored gate release values can be below the UI's minimum of 10 ms.
    return state->attack < DYNAMICS_ATTACK_MAX && state->release < DYNAMICS_RELEASE_MAX &&
           state->hold < GATE_HOLD_MAX && state->threshold <= 2 * (GATE_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN);
}

static const char *query_gate(struct session *session, unsigned channel, const struct compact_dsp_profile *compact,
                              bool v0104p, struct gate *state)
{
    uint8_t record[GATE_RECORD_SIZE];
    unsigned stride = compact || v0104p ? CLASSIC_INPUT_RECORD_STRIDE : INPUT_RECORD_STRIDE;
    unsigned address = GATE_OFFSET + stride * channel;
    const char *error;
    if (compact)
        error = query_compact_record(session, compact, address, record, sizeof(record));
    else if (v0104p)
        error = query_v0104_record(session, address, record, sizeof(record));
    else
        error = query_record(session, address, record, sizeof(record));
    if (error != NULL)
        return error;
    *state = decode_gate(record);
    return gate_in_range(state) ? NULL : "invalid raw gate value";
}

static void print_gate(unsigned channel, const struct gate *state, const char *suffix)
{
    printf("%s Gate Threshold %.1f dB Attack %u ms Release %u ms Hold %u ms%s\n",
           channels[channel], state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN,
           state->attack + 1, state->release + 1, state->hold + 1, suffix);
}

#ifdef DSP408_ENABLE_USB
static void print_mini_gate(unsigned channel, const struct gate *state, bool json)
{
    unsigned threshold_max = 2 * (GATE_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN);
    if (json)
        printf("%s{\"channel\":\"%s\",\"threshold_db\":", channel == IN_A ? "" : ",", channels[channel]);
    else
        printf("%s Gate Threshold ", channels[channel]);
    print_mini_dynamics_value(state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, state->threshold,
                             threshold_max, 1, " dB", json);
    fputs(json ? ",\"attack_ms\":" : " Attack ", stdout);
    print_mini_dynamics_value(state->attack + 1, state->attack, DYNAMICS_ATTACK_MAX - 1, 0, " ms", json);
    fputs(json ? ",\"release_ms\":" : " Release ", stdout);
    print_mini_dynamics_value(state->release + 1, state->release, DYNAMICS_RELEASE_MAX - 1, 0, " ms", json);
    fputs(json ? ",\"hold_ms\":" : " Hold ", stdout);
    print_mini_dynamics_value(state->hold + 1, state->hold, GATE_HOLD_MAX - 1, 0, " ms", json);
    if (json)
        printf(",\"threshold_raw\":%u,\"attack_raw\":%u,\"release_raw\":%u,\"hold_raw\":%u",
               state->threshold, state->attack, state->release, state->hold);
    print_mini_dynamics_bypass(state->threshold, threshold_max, json);
    if (json)
        putchar('}');
}

static int read_mini_gates(struct session *session, const char *name, bool json)
{
    enum { MINI_GATE_ADDRESS = 26 };
    uint8_t records[IN_D * MINI_INPUT_STRIDE + GATE_RECORD_SIZE];
    const char *error = query_mini_record(session, MINI_GATE_ADDRESS, records, sizeof(records));
    if (error != NULL) {
        fprintf(stderr, "Mini Gate: %s\n", error);
        return 1;
    }
    printf(json ? "{\"firmware\":\"%s\",\"inputs\":[" : "DSP: %s\n", name);
    for (unsigned input = IN_A; input <= IN_D; input++) {
        struct gate state = decode_gate(records + MINI_INPUT_STRIDE * input);
        print_mini_gate(input, &state, json);
    }
    if (json)
        puts("]}");
    return 0;
}
#endif

int read_gates(struct session *session, const char *name, bool json)
{
#ifdef DSP408_ENABLE_USB
    if (session->usb && mini_firmware_for(name))
        return read_mini_gates(session, name, json);
#endif
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    bool v0104p = strcmp(name, dsp408_v0104p_firmware) == 0;
    unsigned count = compact ? COMPACT_INPUT_COUNT : IN_D + 1;
    struct gate state[IN_D + 1];
    for (unsigned channel = IN_A; channel < count; channel++) {
        const char *error = query_gate(session, channel, compact, v0104p, &state[channel]);
        if (error != NULL) {
            fprintf(stderr, "%s Gate: %s\n", channels[channel], error);
            return 1;
        }
    }
    if (json)
        printf("{\"firmware\":\"%s\",\"inputs\":[", name);
    else
        printf("DSP: %s\n", name);
    for (unsigned channel = IN_A; channel < count; channel++) {
        const struct gate *gate = &state[channel];
        if (json) {
            printf("%s{\"channel\":\"%s\",\"threshold_db\":%.1f,\"attack_ms\":%u,\"release_ms\":%u,\"hold_ms\":%u}",
                   channel == IN_A ? "" : ",", channels[channel], gate->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN,
                   gate->attack + 1, gate->release + 1, gate->hold + 1);
        } else {
            print_gate(channel, gate, "");
        }
    }
    if (json)
        puts("]}");
    return 0;
}

static unsigned input_compressor_address(unsigned channel)
{
    return INPUT_COMPRESSOR_OFFSET + INPUT_RECORD_STRIDE * channel;
}

static const char *query_input_compressor(struct session *session, unsigned channel, struct input_compressor *state)
{
    uint8_t record[INPUT_COMPRESSOR_RECORD_SIZE];
    const char *error = query_record(session, input_compressor_address(channel), record, sizeof(record));
    if (error != NULL)
        return error;
    *state = (struct input_compressor) {
        .dynamics = decode_dynamics(record), .frequency = read_u16(record + 10),
        .context = record[INPUT_COMPRESSOR_CONTEXT_OFFSET], .type = record[INPUT_COMPRESSOR_CONTEXT_OFFSET + 1]
    };
    if (!dynamics_timing_and_threshold_in_range(&state->dynamics) ||
        state->frequency > FREQUENCY_RAW_MAX || state->type > INPUT_COMPRESSOR_TYPE_MAX)
        return "invalid raw compressor value";
    return NULL;
}

static void print_input_compressor(unsigned channel, const struct input_compressor *state, const char *suffix)
{
    const struct dynamics *dynamics = &state->dynamics;
    printf("%s Compressor Threshold %.1f dB Ratio %u Attack %u ms Release %u ms Knee %u dB Frequency %.2f Hz Type %u%s\n",
           channels[channel], dynamics->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, dynamics->ratio,
           dynamics->attack + 1, dynamics->release + 1, dynamics->knee,
           frequency_hz(state->frequency), state->type, suffix);
}

int read_input_compressors(struct session *session, const char *name, bool json)
{
    struct input_compressor state[IN_D + 1];
    for (unsigned channel = IN_A; channel <= IN_D; channel++) {
        const char *error = query_input_compressor(session, channel, &state[channel]);
        if (error != NULL) {
            fprintf(stderr, "%s Compressor: %s\n", channels[channel], error);
            return 1;
        }
    }
    if (json)
        printf("{\"firmware\":\"%s\",\"inputs\":[", name);
    else
        printf("DSP: %s\n", name);
    for (unsigned channel = IN_A; channel <= IN_D; channel++) {
        const struct input_compressor *compressor = &state[channel];
        if (json) {
            printf("%s{\"channel\":\"%s\"", channel == IN_A ? "" : ",", channels[channel]);
            print_dynamics_json_fields(&compressor->dynamics);
            printf(",\"frequency_hz\":%.6f,\"type\":%u}", frequency_hz(compressor->frequency), compressor->type);
        } else {
            print_input_compressor(channel, compressor, "");
        }
    }
    if (json)
        puts("]}");
    return 0;
}

static void encode_dynamics(uint8_t *record, const struct dynamics *target)
{
    write_u16(record, target->ratio);
    write_u16(record + 2, target->attack);
    write_u16(record + 4, target->release);
    write_u16(record + 6, target->knee);
    write_u16(record + 8, target->threshold);
}

static void encode_gate(uint8_t *record, const struct gate *target)
{
    write_u16(record, target->attack);
    write_u16(record + 2, target->release);
    write_u16(record + 4, target->hold);
    write_u16(record + 6, target->threshold);
}

static void encode_compact_limiter(uint8_t *record, const struct dynamics *target)
{
    write_u16(record, target->attack);
    write_u16(record + 2, target->release);
    write_u16(record + 4, target->knee);
    write_u16(record + 6, target->threshold);
}

static bool compact_dynamics_record_in_range(enum mode mode, const uint8_t *record)
{
    if (mode == SET_GATE) {
        struct gate gate = decode_gate(record);
        return gate_in_range(&gate);
    }
    struct dynamics state = mode == SET_LIMITER ? decode_classic_limiter(record) : decode_dynamics(record);
    return classic_dynamics_timing_and_threshold_in_range(&state) &&
           state.ratio <= DYNAMICS_RATIO_MAX && state.knee <= DYNAMICS_KNEE_MAX;
}

int write_compact_dynamics(struct session *session, const struct compact_dsp_profile *compact,
                           enum mode mode, unsigned channel, const struct gate *gate,
                           const struct dynamics *dynamics)
{
    bool input = mode == SET_GATE;
    bool limiter = mode == SET_LIMITER;
    if (!input && !limiter && mode != SET_OUTPUT_COMPRESSOR)
        return 2;
    unsigned first = input ? IN_A : OUT_1;
    unsigned count = input ? COMPACT_INPUT_COUNT : compact->output_count;
    if (channel < first || channel - first >= count) {
        fputs("Dynamics writes require a physical channel in the corresponding bank.\n", stderr);
        return 2;
    }
    if (limiter && dynamics->ratio != CLASSIC_LIMITER_RATIO) {
        fputs("The compact DSP limiter requires its fixed ratio index 15.\n", stderr);
        return 2;
    }
    unsigned index = channel - first;
    unsigned selector = input ? index : COMPACT_INPUT_COUNT + index;
    unsigned address = input ? GATE_OFFSET + CLASSIC_INPUT_RECORD_STRIDE * index
                             : compact_output_dynamics_address(index);
    unsigned size = input ? GATE_RECORD_SIZE : COMPACT_OUTPUT_DYNAMICS_SIZE;
    unsigned offset = limiter ? OUTPUT_COMPRESSOR_RECORD_SIZE : 0;
    unsigned write_size = input ? GATE_RECORD_SIZE : limiter ? CLASSIC_LIMITER_RECORD_SIZE : OUTPUT_COMPRESSOR_RECORD_SIZE;
    uint8_t body[2 + OUTPUT_COMPRESSOR_RECORD_SIZE] = {settings[mode].command, (uint8_t)selector};
    uint8_t *target = body + 2;
    if (input)
        encode_gate(target, gate);
    else if (limiter)
        encode_compact_limiter(target, dynamics);
    else
        encode_dynamics(target, dynamics);
    if (!compact_dynamics_record_in_range(mode, target)) {
        fputs("Dynamics values are outside the supported range.\n", stderr);
        return 2;
    }

    const char *name = settings[mode].name;
    uint16_t links[OUTPUT_COUNT], after_links[OUTPUT_COUNT];
    const char *error = query_compact_links(session, compact, first, count, links);
    if (error != NULL) {
        fprintf(stderr, "%s %s: could not verify channel links (%s).\n", channels[channel], name, error);
        return 1;
    }
    if (!compact_link_bank_valid(links, count) || !compact_channel_independent(links, count, index)) {
        fprintf(stderr, "%s %s: the selected channel must be independent with a valid link bank.\n",
                channels[channel], name);
        return COMPACT_CHANNEL_LINKED;
    }
    uint8_t before[COMPACT_OUTPUT_DYNAMICS_SIZE], after[COMPACT_OUTPUT_DYNAMICS_SIZE];
    error = query_compact_record(session, compact, address, before, size);
    if (error != NULL) {
        fprintf(stderr, "%s %s: could not read the previous dynamics record (%s).\n", channels[channel], name, error);
        return 1;
    }
    if (!compact_dynamics_record_in_range(mode, before + offset)) {
        fprintf(stderr, "%s %s: stored dynamics values are outside the supported range.\n", channels[channel], name);
        return COMPACT_DYNAMICS_UNSUPPORTED;
    }
    if (!write_ack_sized(session, mode, channel, body, 2 + write_size))
        return 1;

    error = query_compact_links(session, compact, first, count, after_links);
    if (error == NULL)
        error = query_compact_record(session, compact, address, after, size);
    if (error != NULL) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback failed (%s).\n", channels[channel], name, error);
        return 1;
    }
    memcpy(before + offset, target, write_size);
    if (memcmp(before, after, size) != 0 || memcmp(links, after_links, count * sizeof(links[0])) != 0) {
        fprintf(stderr, "%s %s: DSP ACK received. The readback did not confirm the dynamics and links.\n",
                channels[channel], name);
        return 1;
    }
    if (input)
        print_gate(channel, gate, " (ACK and readback confirmed)");
    else
        print_output_dynamics(channel, name, dynamics, " (ACK and readback confirmed)");
    return 0;
}

static bool same_dynamics(const struct dynamics *actual, const struct dynamics *target)
{
    return actual->threshold == target->threshold && actual->ratio == target->ratio &&
           actual->attack == target->attack && actual->release == target->release && actual->knee == target->knee;
}

int write_limiter(struct session *session, unsigned channel, const struct dynamics *target)
{
    uint8_t body[2 + LIMITER_RECORD_SIZE] = { WRITE_LIMITER, (uint8_t)channel };
    encode_dynamics(body + 2, target);
    if (session->loan && session->loan->fader_guard) {
        struct block_location location = fir_limiter[channel - OUT_1];
        uint8_t record[LIMITER_RECORD_SIZE];
        int check = verify_fader_channel(session, channel, location.block * BLOCK_DATA_SIZE + location.offset,
                                         record, sizeof(record));
        if (check)
            return check;
        if (!mapping_siblings_match(session->loan->fader_guard, record, body + 2, sizeof(record)))
            return FADER_CONTEXT_CHANGED;
    }
    if (!write_ack(session, SET_LIMITER, channel, body))
        return 1;

    struct dynamics actual;
    const char *error = query_limiter(session, channel, &actual);
    if (error != NULL) {
        fprintf(stderr, "%s Limiter: DSP ACK received. The readback failed (%s).\n",
                channels[channel], error);
        return 1;
    }
    if (!same_dynamics(&actual, target)) {
        fprintf(stderr, "%s Limiter: DSP ACK received. The readback returned different raw values.\n",
                channels[channel]);
        return 1;
    }
    print_output_dynamics(channel, "Limiter", &actual, " (ACK and readback confirmed)");
    return 0;
}

int write_gate(struct session *session, unsigned channel, const struct gate *target)
{
    uint8_t body[2 + GATE_RECORD_SIZE] = { WRITE_GATE, (uint8_t)channel };
    encode_gate(body + 2, target);
    if (session->loan && session->loan->fader_guard) {
        uint8_t record[GATE_RECORD_SIZE];
        int check = verify_fader_channel(session, channel, GATE_OFFSET + INPUT_RECORD_STRIDE * channel,
                                         record, sizeof(record));
        if (check)
            return check;
        if (!mapping_siblings_match(session->loan->fader_guard, record, body + 2, sizeof(record)))
            return FADER_CONTEXT_CHANGED;
    }
    if (!write_ack(session, SET_GATE, channel, body))
        return 1;

    struct gate actual;
    const char *error = query_gate(session, channel, NULL, false, &actual);
    if (error != NULL) {
        fprintf(stderr, "%s Gate: DSP ACK received. The readback failed (%s).\n",
                channels[channel], error);
        return 1;
    }
    if (actual.threshold != target->threshold || actual.attack != target->attack ||
        actual.release != target->release || actual.hold != target->hold) {
        fprintf(stderr, "%s Gate: DSP ACK received. The readback returned different raw values.\n", channels[channel]);
        return 1;
    }
    print_gate(channel, &actual, " (ACK and readback confirmed)");
    return 0;
}

int write_input_compressor(struct session *session, unsigned channel, const struct input_compressor *target)
{
    uint8_t body[2 + INPUT_COMPRESSOR_RECORD_SIZE] = { WRITE_INPUT_COMPRESSOR, (uint8_t)channel };
    uint8_t previous[INPUT_COMPRESSOR_RECORD_SIZE], context;
    const char *error = NULL;
    if (session->loan && session->loan->fader_guard) {
        int check = verify_fader_channel(session, channel, input_compressor_address(channel), previous, sizeof(previous));
        if (check)
            return check;
        context = previous[INPUT_COMPRESSOR_CONTEXT_OFFSET];
    } else {
        error = query_record(session, input_compressor_address(channel) + INPUT_COMPRESSOR_CONTEXT_OFFSET,
                             &context, sizeof(context));
        if (error != NULL) {
            fprintf(stderr, "%s Compressor: Could not read the compressor type context (%s).\n", channels[channel], error);
            return 1;
        }
    }
    uint8_t *record = body + 2;
    encode_dynamics(record, &target->dynamics);
    write_u16(record + 10, target->frequency);
    record[INPUT_COMPRESSOR_CONTEXT_OFFSET] = context;
    record[INPUT_COMPRESSOR_CONTEXT_OFFSET + 1] = (uint8_t)target->type;
    if (session->loan && session->loan->fader_guard &&
        !mapping_siblings_match(session->loan->fader_guard, previous, record, sizeof(previous)))
        return FADER_CONTEXT_CHANGED;
    if (!write_ack(session, SET_INPUT_COMPRESSOR, channel, body))
        return 1;

    struct input_compressor actual;
    error = query_input_compressor(session, channel, &actual);
    if (error != NULL) {
        fprintf(stderr, "%s Compressor: DSP ACK received. The readback failed (%s).\n",
                channels[channel], error);
        return 1;
    }
    if (!same_dynamics(&actual.dynamics, &target->dynamics) || actual.frequency != target->frequency ||
        actual.type != target->type || actual.context != context) {
        fprintf(stderr, "%s Compressor: DSP ACK received. The readback returned different raw values.\n",
                channels[channel]);
        return 1;
    }
    print_input_compressor(channel, &actual, " (ACK and readback confirmed)");
    return 0;
}

static bool parse_threshold(const char *text, int maximum, unsigned *raw)
{
    struct db_input threshold;
    if (!parse_db(text, DYNAMICS_THRESHOLD_MIN, maximum, &threshold)) {
        fprintf(stderr, "Threshold must be a decimal number between %d and %s%d dB.\n",
                DYNAMICS_THRESHOLD_MIN, maximum > 0 ? "+" : "", maximum);
        return false;
    }
    *raw = (unsigned)(threshold.hundredths / 50 - DYNAMICS_THRESHOLD_MIN * 2);
    return true;
}

bool parse_limiter_threshold(const char *text, unsigned *raw)
{
    return parse_threshold(text, DYNAMICS_THRESHOLD_MAX, raw);
}

static bool parse_knee(const char *text, unsigned *raw)
{
    struct db_input db;
    if (!parse_db(text, 0, DYNAMICS_KNEE_MAX, &db) || db.tail_sign || db.hundredths % 100) {
        fprintf(stderr, "Knee must be an integer between 0 and %d dB.\n", DYNAMICS_KNEE_MAX);
        return false;
    }
    *raw = (unsigned)(db.hundredths / 100);
    return true;
}

static bool parse_dynamics(char *const args[], struct dynamics *target)
{
    if (!parse_threshold(args[0], DYNAMICS_THRESHOLD_MAX, &target->threshold) ||
        !parse_integer(args[1], "Ratio", 0, DYNAMICS_RATIO_MAX, &target->ratio) ||
        !parse_integer(args[2], "Attack", 1, DYNAMICS_ATTACK_MAX, &target->attack) ||
        !parse_integer(args[3], "Release", DYNAMICS_RELEASE_MIN, DYNAMICS_RELEASE_MAX, &target->release) ||
        !parse_knee(args[4], &target->knee))
        return false;

    target->attack--;
    target->release--;
    return true;
}

bool parse_limiter(char *const args[], unsigned *channel, struct dynamics *target)
{
    *channel = find_channel(args[0], strlen(args[0]));
    if (!setting_supports_channel(SET_LIMITER, *channel)) {
        fputs("Invalid output. Use Out1 through Out8.\n", stderr);
        return false;
    }
    return parse_dynamics(args + 1, target);
}

static bool parse_dynamics_input(enum mode mode, const char *text, unsigned *channel)
{
    *channel = find_channel(text, strlen(text));
    if (setting_supports_channel(mode, *channel))
        return true;
    fputs("Invalid input. Use InA through InD.\n", stderr);
    return false;
}

bool parse_gate(char *const args[], unsigned *channel, struct gate *target)
{
    if (!parse_dynamics_input(SET_GATE, args[0], channel) ||
        !parse_threshold(args[1], GATE_THRESHOLD_MAX, &target->threshold) ||
        !parse_integer(args[2], "Attack", 1, DYNAMICS_ATTACK_MAX, &target->attack) ||
        !parse_integer(args[3], "Release", DYNAMICS_RELEASE_MIN, DYNAMICS_RELEASE_MAX, &target->release) ||
        !parse_integer(args[4], "Hold", GATE_HOLD_MIN, GATE_HOLD_MAX, &target->hold))
        return false;
    target->attack--;
    target->release--;
    target->hold--;
    return true;
}

bool parse_input_compressor(char *const args[], unsigned *channel, struct input_compressor *target)
{
    return parse_dynamics_input(SET_INPUT_COMPRESSOR, args[0], channel) &&
           parse_dynamics(args + 1, &target->dynamics) &&
           parse_frequency(args[6], &target->frequency) &&
           parse_integer(args[7], "Type", 0, INPUT_COMPRESSOR_TYPE_MAX, &target->type);
}
