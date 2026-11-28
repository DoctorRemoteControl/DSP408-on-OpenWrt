#ifndef DSP408_CACHE_H
#define DSP408_CACHE_H

#include "dsp408.h"

enum dsp_cache_state { DSP_CACHE_SYNCING, DSP_CACHE_READY, DSP_CACHE_OFFLINE };

struct dsp_cache {
    enum dsp_cache_state state;
    // Positive timestamps mark a complete configuration, including in non-ready states.
    int64_t recorded_at_ms;
    uint8_t config[FIR_CONFIG_SIZE];
    struct dsp_preset_directory presets;
};

int load_dsp_cache(const char *socket_path, struct dsp_cache *cache);
int save_dsp_cache(const char *socket_path, const struct dsp_cache *cache);
int dsp_refresh_pending(const char *socket_path);
int set_dsp_refresh_pending(const char *socket_path, bool pending);
bool dsp_configuration_valid(const uint8_t config[FIR_CONFIG_SIZE]);
int write_cached_status_json(FILE *out, const struct dsp_cache *cache);
int write_metered_status_json(FILE *out, const struct dsp_cache *cache, const uint8_t *meters);
int64_t dsp_wall_time_ms(void);

#endif
