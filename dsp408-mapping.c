#include "dsp408-mapping.h"

#include <string.h>

static const struct mapping_field fields[] = {
    {"gain", SET_GAIN, 0, 0, 2, -60, 12},
    {"mute", SET_MUTE, 0, 0, 1, 0, 1},
    {"phase", SET_PHASE, 0, 0, 2, 0, 1},
    {"delay", SET_DELAY, 0, 0, 2, 0, DELAY_MS_MAX},
    {"peq-frequency-", SET_PEQ, 1, 2, 2, 19.686266, 20160},
    {"peq-q-", SET_PEQ, 2, 4, 1, 0.4, 128},
    {"peq-gain-", SET_PEQ, 3, 0, 2, PEQ_GAIN_MIN, PEQ_GAIN_MAX},
    {"peq-type-", SET_PEQ, 4, 5, 1, 0, 8},
    {"peq-bypass-", SET_PEQ, 5, PEQ_RECORD_SIZE, 1, 0, 1},
    {"matrix-route-", SET_ROUTE, 0, 0, 0, 0, 1},
    {"matrix-gain-", SET_MATRIX_GAIN, 1, 0, 0, -60, 0},
    {"gate-threshold", SET_GATE, 0, 6, 2, DYNAMICS_THRESHOLD_MIN, GATE_THRESHOLD_MAX},
    {"gate-attack", SET_GATE, 1, 0, 2, 1, DYNAMICS_ATTACK_MAX},
    {"gate-release", SET_GATE, 2, 2, 2, DYNAMICS_RELEASE_MIN, DYNAMICS_RELEASE_MAX},
    {"gate-hold", SET_GATE, 3, 4, 2, GATE_HOLD_MIN, GATE_HOLD_MAX},
    {"compressor-threshold", SET_INPUT_COMPRESSOR, 0, 8, 2, DYNAMICS_THRESHOLD_MIN, DYNAMICS_THRESHOLD_MAX},
    {"compressor-ratio", SET_INPUT_COMPRESSOR, 1, 0, 2, 0, DYNAMICS_RATIO_MAX},
    {"compressor-attack", SET_INPUT_COMPRESSOR, 2, 2, 2, 1, DYNAMICS_ATTACK_MAX},
    {"compressor-release", SET_INPUT_COMPRESSOR, 3, 4, 2, DYNAMICS_RELEASE_MIN, DYNAMICS_RELEASE_MAX},
    {"compressor-knee", SET_INPUT_COMPRESSOR, 4, 6, 2, 0, DYNAMICS_KNEE_MAX},
    {"compressor-frequency", SET_INPUT_COMPRESSOR, 5, 10, 2, 19.686266, 20160},
    {"compressor-type", SET_INPUT_COMPRESSOR, 6, 13, 1, 0, INPUT_COMPRESSOR_TYPE_MAX},
    {"limiter", SET_LIMITER, 0, 8, 2, DYNAMICS_THRESHOLD_MIN, DYNAMICS_THRESHOLD_MAX},
    {"limiter-ratio", SET_LIMITER, 1, 0, 2, 0, DYNAMICS_RATIO_MAX},
    {"limiter-attack", SET_LIMITER, 2, 2, 2, 1, DYNAMICS_ATTACK_MAX},
    {"limiter-release", SET_LIMITER, 3, 4, 2, DYNAMICS_RELEASE_MIN, DYNAMICS_RELEASE_MAX},
    {"limiter-knee", SET_LIMITER, 4, 6, 2, 0, DYNAMICS_KNEE_MAX},
};

bool mapping_mode(enum mode mode)
{
    for (size_t i = 0; i < sizeof(fields) / sizeof(*fields); i++)
        if (fields[i].mode == mode)
            return true;
    return false;
}

bool mapping_target(const char *leaf, unsigned channel, struct mapping_target *target)
{
    if (!leaf || channel >= CHANNEL_COUNT)
        return false;
    unsigned index = 0;
    for (size_t i = 0; i < sizeof(fields) / sizeof(*fields); i++) {
        const struct mapping_field *field = &fields[i];
        bool peq = field->mode == SET_PEQ;
        bool matrix = field->mode == SET_ROUTE || field->mode == SET_MATRIX_GAIN;
        unsigned base = index;
        index += peq ? PEQ_OUTPUT_BANDS : matrix ? IN_D + 1 : 1;
        size_t length = strlen(field->name);
        if (strncmp(leaf, field->name, length))
            continue;
        const char *suffix = leaf + length;
        unsigned selector = 0;
        if (peq) {
            unsigned bands = channel < OUT_1 ? PEQ_INPUT_BANDS : PEQ_OUTPUT_BANDS;
            if (*suffix < '1' || *suffix >= (int)('1' + bands) || suffix[1])
                return false;
            selector = (unsigned)(*suffix - '1');
        } else if (matrix) {
            if (strlen(suffix) != 3 || strncmp(suffix, "In", 2) || suffix[2] < 'A' || suffix[2] > 'D')
                return false;
            selector = (unsigned)(suffix[2] - 'A');
        } else if (*suffix) {
            continue;
        }
        if (base + selector >= MAPPING_TARGET_LIMIT ||
            ((matrix || field->mode == SET_LIMITER) && channel < OUT_1) ||
            ((field->mode == SET_GATE || field->mode == SET_INPUT_COMPRESSOR) && channel >= OUT_1))
            return false;
        *target = (struct mapping_target){field, selector, base + selector};
        return true;
    }
    return false;
}

bool mapping_siblings_match(const struct mapping_target *target, const uint8_t *before,
                            const uint8_t *after, unsigned length)
{
    unsigned start = target->field->offset, end = start + target->field->width;
    return end <= length && !memcmp(before, after, start) && !memcmp(before + end, after + end, length - end);
}
