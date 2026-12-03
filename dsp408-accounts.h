#ifndef DSP408_ACCOUNTS_H
#define DSP408_ACCOUNTS_H

#include <stdbool.h>

enum dsp_account_role {
    DSP_ROLE_ADMIN,
    DSP_ROLE_TECH,
    DSP_ROLE_VOLUME,
    DSP_ROLE_READ,
    DSP_ROLE_SURFACE
};

struct mapping_field;

struct dsp_account {
    /* Set only for a direct, single-function scope. */
    const struct mapping_field *function;
    enum dsp_account_role role;
    bool manage_accounts;
    char username[33];
    /* Scope fields are empty for administrators and unscoped surface accounts. */
    char area[25];
    char device[25];
    char channels[121];
    double min_gain, max_gain;
};

/* Resolve a cookie against the current account and area configuration. */
bool dsp_account_session(const char *base, const char *runtime, const char *cookie, struct dsp_account *account);
bool dsp_surface_scope(const char *base, const char *runtime, const char *cookie,
                       const char *surface, const char *revision, struct dsp_account *account);
bool dsp_surface_write_allowed(const char *base, const char *runtime, const char *cookie,
                               const char *surface, const char *revision, const char *widget,
                               const char *operation, const char *channel, double value);
int run_account_cgi(const char *base, const char *runtime, const char *origin);

#endif
