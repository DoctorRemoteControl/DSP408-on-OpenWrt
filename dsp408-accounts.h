#ifndef DSP408_ACCOUNTS_H
#define DSP408_ACCOUNTS_H

#include <stdbool.h>

enum dsp_account_role {
    DSP_ROLE_ADMIN,
    DSP_ROLE_TECH,
    DSP_ROLE_VOLUME,
    DSP_ROLE_READ
};

struct dsp_account {
    enum dsp_account_role role;
    char username[33];
    /* Scope fields are empty for administrators. Channels are canonical IDs or "*". */
    char area[25];
    char device[25];
    char channels[121];
    double min_gain, max_gain;
};

/* Resolve a cookie against the current account and area configuration. */
bool dsp_account_session(const char *base, const char *runtime, const char *cookie, struct dsp_account *account);
int run_account_cgi(const char *base, const char *runtime, const char *origin);

#endif
