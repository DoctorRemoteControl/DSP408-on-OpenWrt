#include "dsp408.h"

#include <stdio.h>
#include <string.h>

static const struct block_location fir_limiter[] = {
    {0x0d, 8},  {0x0f, 16}, {0x11, 24}, {0x13, 32},
    {0x15, 40}, {0x17, 48}, {0x1a, 6},  {0x1c, 14}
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

static void print_limiter(unsigned channel, const struct dynamics *state, const char *suffix)
{
    printf("%s Limiter Threshold %.1f dB Ratio %u Attack %u ms Release %u ms Knee %u dB%s\n",
           channels[channel], state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, state->ratio,
           state->attack + 1, state->release + 1, state->knee, suffix);
}

static void print_dynamics_json_fields(const struct dynamics *state)
{
    printf(",\"threshold_db\":%.1f,\"ratio\":%u,\"attack_ms\":%u,\"release_ms\":%u,\"knee_db\":%u",
           state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN, state->ratio,
           state->attack + 1, state->release + 1, state->knee);
}

int read_limiters(struct session *session, const char *name, bool json)
{
    struct dynamics state[OUT_8 - OUT_1 + 1];
    for (unsigned channel = OUT_1; channel <= OUT_8; channel++) {
        const char *error = query_limiter(session, channel, &state[channel - OUT_1]);
        if (error != NULL) {
            fprintf(stderr, "%s Limiter: %s\n", channels[channel], error);
            return 1;
        }
    }

    if (json)
        printf("{\"firmware\":\"%s\",\"outputs\":[", name);
    else
        printf("DSP: %s\n", name);
    for (unsigned channel = OUT_1; channel <= OUT_8; channel++) {
        const struct dynamics *limiter = &state[channel - OUT_1];
        if (json) {
            printf("%s{\"channel\":\"%s\"", channel == OUT_1 ? "" : ",", channels[channel]);
            print_dynamics_json_fields(limiter);
            putchar('}');
        } else {
            print_limiter(channel, limiter, "");
        }
    }
    if (json)
        puts("]}");
    return 0;
}

static const char *query_gate(struct session *session, unsigned channel, struct gate *state)
{
    uint8_t record[GATE_RECORD_SIZE];
    const char *error = query_record(session, GATE_OFFSET + INPUT_RECORD_STRIDE * channel, record, sizeof(record));
    if (error != NULL)
        return error;
    *state = (struct gate) {
        .attack = read_u16(record), .release = read_u16(record + 2),
        .hold = read_u16(record + 4), .threshold = read_u16(record + 6)
    };
    // Stored gate release values can be below the UI's minimum of 10 ms.
    if (state->attack >= DYNAMICS_ATTACK_MAX || state->release >= DYNAMICS_RELEASE_MAX ||
        state->hold >= GATE_HOLD_MAX || state->threshold > 2 * (GATE_THRESHOLD_MAX - DYNAMICS_THRESHOLD_MIN))
        return "invalid raw gate value";
    return NULL;
}

static void print_gate(unsigned channel, const struct gate *state, const char *suffix)
{
    printf("%s Gate Threshold %.1f dB Attack %u ms Release %u ms Hold %u ms%s\n",
           channels[channel], state->threshold / 2.0 + DYNAMICS_THRESHOLD_MIN,
           state->attack + 1, state->release + 1, state->hold + 1, suffix);
}

int read_gates(struct session *session, const char *name, bool json)
{
    struct gate state[IN_D + 1];
    for (unsigned channel = IN_A; channel <= IN_D; channel++) {
        const char *error = query_gate(session, channel, &state[channel]);
        if (error != NULL) {
            fprintf(stderr, "%s Gate: %s\n", channels[channel], error);
            return 1;
        }
    }
    if (json)
        printf("{\"firmware\":\"%s\",\"inputs\":[", name);
    else
        printf("DSP: %s\n", name);
    for (unsigned channel = IN_A; channel <= IN_D; channel++) {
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

static bool same_dynamics(const struct dynamics *actual, const struct dynamics *target)
{
    return actual->threshold == target->threshold && actual->ratio == target->ratio &&
           actual->attack == target->attack && actual->release == target->release && actual->knee == target->knee;
}

int write_limiter(struct session *session, unsigned channel, const struct dynamics *target)
{
    uint8_t body[2 + LIMITER_RECORD_SIZE] = { WRITE_LIMITER, (uint8_t)channel };
    encode_dynamics(body + 2, target);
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
    print_limiter(channel, &actual, " (ACK and readback confirmed)");
    return 0;
}

int write_gate(struct session *session, unsigned channel, const struct gate *target)
{
    uint8_t body[2 + GATE_RECORD_SIZE] = { WRITE_GATE, (uint8_t)channel };
    write_u16(body + 2, target->attack);
    write_u16(body + 4, target->release);
    write_u16(body + 6, target->hold);
    write_u16(body + 8, target->threshold);
    if (!write_ack(session, SET_GATE, channel, body))
        return 1;

    struct gate actual;
    const char *error = query_gate(session, channel, &actual);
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
    uint8_t context;
    const char *error = query_record(session, input_compressor_address(channel) + INPUT_COMPRESSOR_CONTEXT_OFFSET,
                                     &context, sizeof(context));
    if (error != NULL) {
        fprintf(stderr, "%s Compressor: Could not read the compressor type context (%s).\n", channels[channel], error);
        return 1;
    }
    uint8_t *record = body + 2;
    encode_dynamics(record, &target->dynamics);
    write_u16(record + 10, target->frequency);
    record[INPUT_COMPRESSOR_CONTEXT_OFFSET] = context;
    record[INPUT_COMPRESSOR_CONTEXT_OFFSET + 1] = (uint8_t)target->type;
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
    double threshold;
    if (!parse_decimal(text, &threshold) || !(threshold >= DYNAMICS_THRESHOLD_MIN && threshold <= maximum)) {
        fprintf(stderr, "Threshold must be a decimal number between %d and %s%d dB.\n",
                DYNAMICS_THRESHOLD_MIN, maximum > 0 ? "+" : "", maximum);
        return false;
    }
    *raw = (unsigned)((threshold - DYNAMICS_THRESHOLD_MIN) * 2.0 + 0.5);
    return true;
}

static bool parse_dynamics(char *const args[], struct dynamics *target)
{
    if (!parse_threshold(args[0], DYNAMICS_THRESHOLD_MAX, &target->threshold) ||
        !parse_integer(args[1], "Ratio", 0, DYNAMICS_RATIO_MAX, &target->ratio) ||
        !parse_integer(args[2], "Attack", 1, DYNAMICS_ATTACK_MAX, &target->attack) ||
        !parse_integer(args[3], "Release", DYNAMICS_RELEASE_MIN, DYNAMICS_RELEASE_MAX, &target->release) ||
        !parse_integer(args[4], "Knee", 0, DYNAMICS_KNEE_MAX, &target->knee))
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
