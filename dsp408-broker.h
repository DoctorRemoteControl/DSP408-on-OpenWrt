#ifndef DSP408_BROKER_H
#define DSP408_BROKER_H

#include "dsp408-mapping.h"

enum { LOAN_METER_REPLY = 'M' };

struct dsp_cache;

struct dsp_loan {
    const struct dsp_cache *reviewed;
    bool require_independent_gain;
    const struct mapping_target *fader_guard;
    int control;
    int fd;
    int priority;
    uint8_t handshake[HANDSHAKE_FRAME_COUNT][MAX_FRAME_SIZE];
};

int request_dsp_refresh(const char *socket_path);
void send_direct_link_endpoint(int client, const struct sockaddr_in *destination, int64_t deadline);
int prepare_direct_link_session(const char *socket_path, struct sockaddr_in *destination);
bool dsp_broker_running(const char *socket_path);
enum meter_result read_status_service(const char *socket_path, char *buffer, size_t capacity, size_t *length);
int borrow_dsp_session(const char *socket_path, struct dsp_loan *loan);
int finish_dsp_session(struct dsp_loan *loan, bool healthy, const struct dsp_capture *capture, bool complete);

#endif
