#ifndef DSP408_MAPPING_H
#define DSP408_MAPPING_H

#include "dsp408.h"

/* operand counts from the form's value field. offset/width identify the writable
 * bytes of a complete DSP record. PEQ bypass lives just after its encoded band. */
struct mapping_field {
    const char *name;
    enum mode mode;
    unsigned operand, offset, width;
    double minimum, maximum;
};

struct mapping_target {
    const struct mapping_field *field;
    unsigned selector, index;
};

enum { MAPPING_TARGET_LIMIT = 128 };

bool mapping_mode(enum mode mode);
bool mapping_target(const char *leaf, unsigned channel, struct mapping_target *target);
bool mapping_siblings_match(const struct mapping_target *target, const uint8_t *before,
                            const uint8_t *after, unsigned length);

#endif
