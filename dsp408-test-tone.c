#include "dsp408.h"

#include <string.h>

enum { TONE_ANALOG, TONE_PINK, TONE_WHITE, TONE_SINE, TONE_SOURCE_COUNT };

static const char *const sources[TONE_SOURCE_COUNT] = { "analog", "pink", "white", "sine" };

// The selector order matches the original editor.
static const double sine_frequencies[] = {
    20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630,
    800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000,
    10000, 12500, 16000, 20000
};
_Static_assert(sizeof(sine_frequencies) / sizeof(sine_frequencies[0]) == TEST_TONE_SINE_SELECTOR_MAX + 1,
               "Unexpected test-tone frequency table size");

struct test_tone {
    unsigned source, selector;
};

bool parse_test_tone_source(const char *value, unsigned *source)
{
    for (unsigned index = 0; index < TONE_SOURCE_COUNT; index++) {
        if (strcmp(value, sources[index]) == 0) {
            *source = index;
            return true;
        }
    }
    return false;
}

static const char *read_tone(struct session *session, const char *firmware, const struct compact_dsp_profile *compact,
                             struct test_tone *tone)
{
    enum { DSP408_TEST_TONE_OFFSET = 36, MINI_TEST_TONE_ADDRESS = 420 };
    bool mini = mini_firmware_for(firmware) != NULL;
    const char *error = compact ? query_compact_block(session, (uint8_t)(compact->block_count - 1), compact)
                         : mini ? query_mini_block(session, MINI_TEST_TONE_ADDRESS / BLOCK_DATA_SIZE)
                                : query_v0104_block(session, V0104_BLOCK_COUNT - 1);
    if (error != NULL)
        return error;
    unsigned offset = compact ? compact->test_tone_offset
                        : mini ? MINI_TEST_TONE_ADDRESS % BLOCK_DATA_SIZE : DSP408_TEST_TONE_OFFSET;
    const uint8_t *data = session->response + HEADER_SIZE + 2 + offset;
    *tone = (struct test_tone) { .source = read_u16(data), .selector = read_u16(data + 2) };
    return NULL;
}

static void print_tone(const char *firmware, const struct test_tone *tone, bool json, bool confirmed)
{
    const char *source = tone->source < TONE_SOURCE_COUNT ? sources[tone->source] : NULL;
    bool valid_selector = tone->selector <= TEST_TONE_SINE_SELECTOR_MAX;
    if (json) {
        if (confirmed)
            fputs("{\"ok\":true,\"readback\":", stdout);
        printf("{\"firmware\":\"%s\",\"source_raw\":%u,\"sine_selector_raw\":%u,\"source\":",
               firmware, tone->source, tone->selector);
        if (source)
            printf("\"%s\"", source);
        else
            fputs("null", stdout);
        fputs(",\"sine_frequency_hz\":", stdout);
        if (valid_selector)
            printf("%.1f", sine_frequencies[tone->selector]);
        else
            fputs("null", stdout);
        puts(confirmed ? "}}" : "}");
        return;
    }
    printf("Test tone%s: source %s (%u), sine selector %u",
           confirmed ? " confirmed" : "", source ? source : "unknown", tone->source, tone->selector);
    if (valid_selector)
        printf(" (%.1f Hz)", sine_frequencies[tone->selector]);
    putchar('\n');
}

int run_test_tone(struct session *session, const char *firmware, const struct compact_dsp_profile *compact,
                  enum mode mode, unsigned value, bool json)
{
    struct test_tone actual;
    if (mode != SET_TEST_TONE_SINE) {
        const char *error = mode == SET_TEST_TONE_SOURCE ? discard_pending_responses(session) : NULL;
        if (error == NULL)
            error = read_tone(session, firmware, compact, &actual);
        if (error) {
            fprintf(stderr, "Test-tone read: %s.\n", error);
            return 1;
        }
        if (mode == TEST_TONE) {
            print_tone(firmware, &actual, json, false);
            return 0;
        }
        if (actual.selector > TEST_TONE_SINE_SELECTOR_MAX && value != TONE_ANALOG) {
            fputs("Stored test-tone sine selector is outside the supported range.\n", stderr);
            return COMPACT_TONE_SELECTOR_INVALID;
        }
    }

    struct test_tone target = { .source = TONE_SINE, .selector = value };
    if (mode == SET_TEST_TONE_SOURCE) {
        target.source = value;
        target.selector = actual.selector <= TEST_TONE_SINE_SELECTOR_MAX ? actual.selector : 0;
    }

    const char *error = discard_pending_responses(session);
    if (error) {
        fprintf(stderr, "Test-tone session: %s.\n", error);
        return 1;
    }
    uint8_t body[] = { WRITE_TEST_TONE, (uint8_t)target.source, (uint8_t)target.selector };
    error = exchange(session, body, sizeof(body), WRITE_ACK);
    if (error == NULL && session->response[4] != 1)
        error = "unexpected ACK length";
    if (error) {
        fprintf(stderr, "Test-tone DSP ACK is missing or invalid (%s). The setting may have changed.\n", error);
        return 1;
    }
    error = discard_pending_responses(session);
    if (error == NULL)
        error = read_tone(session, firmware, compact, &actual);
    if (error) {
        fprintf(stderr, "Test-tone readback failed (%s). The setting may have changed.\n", error);
        return 1;
    }
    if (actual.source != target.source || actual.selector != target.selector) {
        fputs("Test-tone readback differs from the requested source or sine selector. The setting may have changed.\n",
              stderr);
        return 1;
    }
    print_tone(firmware, &actual, json, true);
    return 0;
}
