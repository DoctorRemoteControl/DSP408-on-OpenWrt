#ifndef DSP408_STARTUP_H
#define DSP408_STARTUP_H

#include "dsp408.h"

enum dsp_sync_result { DSP_SYNC_DONE, DSP_SYNC_PENDING, DSP_SYNC_FAILED, DSP_SYNC_MORE };

struct dsp_sync_progress {
    unsigned next, incomplete_dumps, consecutive_block_timeouts, consecutive_optional_timeouts;
    bool missing_block, confirm_sent;
    uint8_t config[FIR_CONFIG_SIZE];
    struct dsp_preset_directory presets;
};

enum dsp_sync_result advance_fir408_sync(struct session *session, struct dsp_sync_progress *progress,
                                        uint8_t handshake[][MAX_FRAME_SIZE], bool startup);

#endif
