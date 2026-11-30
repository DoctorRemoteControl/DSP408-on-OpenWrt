#include "dsp408-startup.h"

#include <errno.h>
#include <string.h>

// FIR408 V0113P startup sequence and window offsets from the original software capture.
static const uint16_t fir_windows[] = { 0, 157, 315, 472, 630, 708, 787, 866, 945, 1024, 1102, 1181 };

enum {
    INIT_STEP, DEVICE_STEP, SYSTEM_STEP, ZERO_BLOCK_STEP, ACTIVE_SLOT_STEP, PRESET_DIRECTORY_STEP,
    FIR_WINDOW_STEP = PRESET_DIRECTORY_STEP + PRESET_COUNT,
    CONFIG_BLOCK_STEP = FIR_WINDOW_STEP + sizeof(fir_windows) / sizeof(fir_windows[0]),
    SESSION_CONFIRM_STEP = CONFIG_BLOCK_STEP + FIR_BLOCK_COUNT,
    STARTUP_ZERO_BLOCK = 0x22, STARTUP_ZERO_BLOCK_SIZE = 20,
    REQUEST_MS = 500, SYNC_BUDGET_MS = 3500, MAX_INCOMPLETE_DUMPS = 3,
    MAX_CONSECUTIVE_BLOCK_TIMEOUTS = 3, MAX_CONSECUTIVE_OPTIONAL_TIMEOUTS = 3
};

static const uint8_t startup_commands[] = {
    HANDSHAKE, DEVICE_INFO, SYSTEM_INFO, STARTUP_ZERO_BLOCK, ACTIVE_PRESET_SLOT_CMD
};
_Static_assert(sizeof(startup_commands) == PRESET_DIRECTORY_STEP, "Startup command count must match the stage order");

static const char *invalid_reply(const char *error)
{
    errno = EPROTO;
    return error;
}

static const char *read_startup_handshake(struct session *session, unsigned step,
                                          uint8_t handshake[][MAX_FRAME_SIZE])
{
    char name[UINT8_MAX];
    const char *error = query_handshake_frame(session, startup_commands[step], name, handshake[step]);
    if (error != NULL)
        return error;
    if (step == INIT_STEP && session->response[4] != 2)
        return invalid_reply("unexpected init reply length");
    if (step == DEVICE_STEP && strcmp(name, supported_firmware) != 0) {
        fprintf(stderr, "DSP synchronization requires %s, received %s.\n", supported_firmware, name);
        return invalid_reply("unsupported firmware");
    }
    if (step == SYSTEM_STEP && session->response[4] != FIR_SYSTEM_INFO_SIZE)
        return invalid_reply("unexpected system information reply length");
    return NULL;
}

static const char *read_startup_step(struct session *session, unsigned step,
                                     uint8_t handshake[][MAX_FRAME_SIZE], struct dsp_preset_directory *presets)
{
    if (step <= SYSTEM_STEP)
        return read_startup_handshake(session, step, handshake);
    if (step < PRESET_DIRECTORY_STEP) {
        uint8_t command = startup_commands[step];
        const char *error = exchange(session, &command, 1, command);
        if (error != NULL)
            return error;
        if (step == ZERO_BLOCK_STEP) {
            if (session->response[4] != STARTUP_ZERO_BLOCK_SIZE)
                return invalid_reply("unexpected startup block reply length");
            record_preset_flags(presets, session->response + HEADER_SIZE + 1);
        } else {
            if (session->response[4] != 2 || session->response[HEADER_SIZE + 1] > PRESET_COUNT)
                return invalid_reply("invalid active preset slot reply");
            presets->active_plus_one = session->response[HEADER_SIZE + 1] + 1;
        }
        return NULL;
    }
    if (step < FIR_WINDOW_STEP)
        return query_preset_slot(session, step - PRESET_DIRECTORY_STEP, presets);
    uint8_t request[] = { READ_FIR_WINDOW, IN_A, 0, 0 };
    write_u16(request + 2, fir_windows[step - FIR_WINDOW_STEP]);
    return exchange(session, request, sizeof(request), READ_FIR_WINDOW);
}

static const char *read_sync_block(struct session *session, struct dsp_sync_progress *progress, unsigned block)
{
    const char *error = query_block(session, (uint8_t)block);
    if (error == NULL) {
        size_t length = block == FIR_BLOCK_COUNT - 1 ? FIR_LAST_BLOCK_SIZE : BLOCK_DATA_SIZE;
        memcpy(progress->config + block * BLOCK_DATA_SIZE, session->response + HEADER_SIZE + 2, length);
    }
    return error;
}

static void report_sync_error(unsigned step, bool startup, const char *error)
{
    if (!startup || (step >= CONFIG_BLOCK_STEP && step < SESSION_CONFIRM_STEP)) {
        unsigned block = startup ? step - CONFIG_BLOCK_STEP : step;
        fprintf(stderr, "DSP synchronization 0x27 block 0x%02X: %s\n", block, error);
    } else if (step < PRESET_DIRECTORY_STEP) {
        fprintf(stderr, "DSP synchronization 0x%02X: %s\n", (unsigned)startup_commands[step], error);
    } else if (step < FIR_WINDOW_STEP) {
        fprintf(stderr, "DSP synchronization 0x29 preset 0x%02X: %s\n", step - PRESET_DIRECTORY_STEP, error);
    } else if (step < CONFIG_BLOCK_STEP) {
        unsigned window = fir_windows[step - FIR_WINDOW_STEP];
        fprintf(stderr, "DSP synchronization 0x56 window %u: %s\n", window, error);
    } else {
        fprintf(stderr, "DSP synchronization 0x12: %s\n", error);
    }
}

enum dsp_sync_result advance_fir408_sync(struct session *session, struct dsp_sync_progress *progress,
                                        uint8_t handshake[][MAX_FRAME_SIZE], bool startup)
{
    if (startup && progress->next == INIT_STEP)
        memset(handshake, 0, HANDSHAKE_FRAME_COUNT * sizeof(handshake[0]));
    if (reset_deadline_with_timeout(session, SYNC_BUDGET_MS) != 0)
        return DSP_SYNC_FAILED;
    int64_t end = session->deadline;
    unsigned first_block = startup ? CONFIG_BLOCK_STEP : 0;
    unsigned steps = startup ? SESSION_CONFIRM_STEP + 1 : FIR_BLOCK_COUNT;
    for (; progress->next < steps; progress->next++) {
        unsigned step = progress->next;
        bool init = startup && step == INIT_STEP;
        bool identity = startup && step == DEVICE_STEP;
        bool confirm = startup && step == SESSION_CONFIRM_STEP;
        bool system = startup && step == SYSTEM_STEP;
        bool block = step >= first_block && !confirm;
        if (confirm && progress->missing_block)
            break;
        unsigned tries = init || confirm ? 1 : 2;
        if (reset_deadline_with_timeout(session, REQUEST_MS) != 0)
            return DSP_SYNC_FAILED;
        // Start a step only if there is time for its retry. A later call resumes at the same step.
        if (session->deadline + (tries - 1) * REQUEST_MS > end)
            return DSP_SYNC_MORE;

        if (confirm && !progress->confirm_sent) {
            // The ACK has no command identifier. Drain buffered replies before sending the notice.
            const char *error = discard_pending_responses(session);
            if (error != NULL) {
                if (errno == ETIMEDOUT)
                    return DSP_SYNC_PENDING;
                report_sync_error(step, startup, error);
                return DSP_SYNC_FAILED;
            }
            if (reset_deadline_with_timeout(session, REQUEST_MS) != 0)
                return DSP_SYNC_FAILED;
            if (session->deadline > end)
                return DSP_SYNC_MORE;
        }
        if (confirm) {
            const char *error = confirm_dsp_session(session, progress->confirm_sent);
            if (error == NULL) {
                progress->confirm_sent = true;
                continue;
            }
            if (errno != ETIMEDOUT) {
                report_sync_error(step, startup, error);
                return DSP_SYNC_FAILED;
            }
            // A delayed generic ACK must be consumed here before the connection can be loaned.
            if (!progress->confirm_sent)
                report_sync_error(step, startup, "reply timed out; still waiting for the ACK");
            progress->confirm_sent = true;
            return DSP_SYNC_PENDING;
        }

        const char *error = NULL;
        for (unsigned attempt = 0; attempt < tries; attempt++) {
            if (attempt > 0) {
                if (reset_deadline_with_timeout(session, REQUEST_MS) != 0)
                    return DSP_SYNC_FAILED;
                if (session->deadline - REQUEST_MS >= end)
                    return DSP_SYNC_PENDING;
                if (session->deadline > end)
                    session->deadline = end;
            }
            error = block ? read_sync_block(session, progress, step - first_block)
                          : read_startup_step(session, step, handshake, &progress->presets);
            if (error == NULL)
                break;
            if (errno != ETIMEDOUT || init) {
                report_sync_error(step, startup, error);
                return DSP_SYNC_FAILED;
            }
        }
        if (error == NULL) {
            progress->consecutive_block_timeouts = 0;
            progress->consecutive_optional_timeouts = 0;
            continue;
        }
        if (identity) {
            report_sync_error(step, startup, "two reply timeouts; keeping firmware identification pending");
            return DSP_SYNC_PENDING;
        } else if (block) {
            report_sync_error(step, startup, "two reply timeouts; configuration dump is incomplete");
            progress->missing_block = true;
            if (++progress->consecutive_block_timeouts == MAX_CONSECUTIVE_BLOCK_TIMEOUTS) {
                fputs("DSP synchronization: three consecutive configuration blocks unanswered.\n", stderr);
                return DSP_SYNC_FAILED;
            }
        } else {
            const char *message = system ? "two reply timeouts; continuing without system information" :
                                           "two reply timeouts; continuing startup";
            report_sync_error(step, startup, message);
            if (++progress->consecutive_optional_timeouts == MAX_CONSECUTIVE_OPTIONAL_TIMEOUTS) {
                fputs("DSP synchronization: probing configuration after three unanswered optional reads.\n", stderr);
                progress->next = first_block;
                return DSP_SYNC_MORE;
            }
        }
    }
    if (!progress->missing_block)
        return DSP_SYNC_DONE;
    if (++progress->incomplete_dumps >= MAX_INCOMPLETE_DUMPS) {
        fputs("DSP synchronization: three incomplete configuration dumps.\n", stderr);
        return DSP_SYNC_FAILED;
    }
    fputs("DSP synchronization: restarting configuration dump at block 0x00.\n", stderr);
    progress->missing_block = false;
    progress->consecutive_block_timeouts = 0;
    progress->next = first_block;
    return DSP_SYNC_PENDING;
}
