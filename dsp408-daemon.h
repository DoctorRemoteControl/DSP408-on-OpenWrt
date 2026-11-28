#ifndef DSP408_DAEMON_H
#define DSP408_DAEMON_H

#include "dsp408.h"

#include <sys/types.h>

struct sockaddr_un;

enum { HANDSHAKE_MS = 2500, SAMPLE_MS = 1000, LOCAL_IO_MS = 500, CLIENT_MS = 4000, BROKER_LEGACY = 3 };
enum meter_sample { METER_SAMPLE_OK, METER_SAMPLE_MISSING, METER_SAMPLE_FAILED, METER_SAMPLE_PARTIAL };

struct meter_connection {
    struct session session;
    const char *firmware;
    int lock;
    int64_t idle_deadline, sampled_at;
    size_t length;
    char json[3072];
};

int run_dsp_broker(int listener, const struct sockaddr_un *local, const struct sockaddr_in *address,
                   const char *lock_path);
enum meter_sample sample_meter(struct meter_connection *meter, const char *firmware, int64_t deadline,
                               uint8_t enabled_limiters);
void disconnect_meter(struct meter_connection *meter);

int install_daemon_signals(void);
bool daemon_stopping(void);
int64_t monotonic_ms(void);
unsigned phase_timeout(int64_t now, int64_t deadline, unsigned limit);
void close_preserving_errno(int fd);

int lock_file(const char *path, int flags);
int lock_with_suffix(const char *path, const char *suffix, int flags);
enum meter_result lock_failure(void);

int unix_address(struct sockaddr_un *address, const char *path);
int remove_stale_socket(const struct sockaddr_un *address);
int bind_local_listener(int listener, const struct sockaddr_un *address);
bool connection_alive(int fd, short events);
int wait_local(int fd, short events, int64_t deadline);
ssize_t read_local(int fd, char *buffer, size_t size, int64_t deadline);
int write_local(int fd, const char *buffer, size_t size, int64_t deadline);
int begin_request(const char *path, char command, int64_t *deadline);
int read_local_status(int fd, int64_t deadline);

#endif
