#include "dsp408.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

bool parse_decimal(const char *text, double *value)
{
    if (text[strspn(text, "0123456789.+-eE")] != '\0')
        return false;

    errno = 0;
    char *end;
    double parsed = strtod(text, &end);
    if (end == text || *end != '\0' || errno == ERANGE)
        return false;
    *value = parsed;
    return true;
}

bool parse_gain_raw(const char *text, unsigned *raw)
{
    struct db_input db;
    if (!parse_db(text, -60, 12, &db))
        return false;
    int lower = db.hundredths - (db.tail_sign < 0);
    int step = lower < -2000 ? 50 : 10;
    int bias = step == 50 ? 6000 : 2800;
    *raw = (unsigned)((lower + bias + step / 2) / step);
    return true;
}

// The typed controls use decimal digits. Preserve which side of an exact DSP
// step the text denotes even when strtod rounds it onto that step.
bool parse_db(const char *text, int minimum, int maximum, struct db_input *db)
{
    double value;
    if (!parse_decimal(text, &value) || !(value >= minimum && value <= maximum))
        return false;
    *db = (struct db_input){ 0 };
    if (value == 0.0)
        return true;

    const char *start = text + (*text == '-' || *text == '+');
    const char *end = start + strcspn(start, "eE");
    const char *point = memchr(start, '.', (size_t)(end - start));
    long keep = (point ? point : end) - start + 2;
    if (*end)
        keep += strtol(end + 1, NULL, 10);
    int sign = *text == '-' ? -1 : 1;
    for (const char *p = start; p < end; p++) {
        if (*p == '.')
            continue;
        if (keep > 0) {
            db->hundredths = db->hundredths * 10 + (*p - '0');
            keep--;
        } else if (*p != '0') {
            db->tail_sign = sign;
        }
    }
    while (keep-- > 0)
        db->hundredths *= 10;
    db->hundredths *= sign;
    return (db->hundredths > minimum * 100 || (db->hundredths == minimum * 100 && db->tail_sign >= 0)) &&
           (db->hundredths < maximum * 100 || (db->hundredths == maximum * 100 && db->tail_sign <= 0));
}

bool parse_integer(const char *text, const char *parameter,
                   unsigned minimum, unsigned maximum, unsigned *target)
{
    char *end;
    unsigned long value = strtoul(text, &end, 10);
    if (end == text || *end != '\0' || strspn(text, "0123456789") != strlen(text) ||
        value < minimum || value > maximum) {
        fprintf(stderr, "%s must be an integer between %u and %u.\n",
                parameter, minimum, maximum);
        return false;
    }
    *target = (unsigned)value;
    return true;
}
