#define _GNU_SOURCE

#include "dsp408-daemon.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t stopping;

static void stop_daemon(int signal)
{
    (void)signal;
    stopping = 1;
}

int install_daemon_signals(void)
{
    struct sigaction action = { .sa_handler = stop_daemon };
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGTERM, &action, NULL) < 0 || sigaction(SIGINT, &action, NULL) < 0)
        return -1;
    return 0;
}

bool daemon_stopping(void)
{
    return stopping != 0;
}

int64_t monotonic_ms(void)
{
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) < 0)
        return -1;
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

unsigned phase_timeout(int64_t now, int64_t deadline, unsigned limit)
{
    if (now < 0 || now >= deadline)
        return 0;
    int64_t remaining = deadline - now;
    return remaining < limit ? (unsigned)remaining : limit;
}

void close_preserving_errno(int fd)
{
    int error = errno;
    close(fd);
    errno = error;
}

int lock_file(const char *path, int flags)
{
    int fd = open(path, O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK | flags, 0600);
    if (fd < 0)
        return -1;
    struct stat info;
    if (fstat(fd, &info) == 0) {
        if (!S_ISREG(info.st_mode) || info.st_uid != geteuid() || info.st_nlink != 1)
            errno = EACCES;
        else if (flock(fd, LOCK_EX | LOCK_NB) == 0)
            return fd;
    }
    close_preserving_errno(fd);
    return -1;
}

int lock_with_suffix(const char *path, const char *suffix, int flags)
{
    char filename[PATH_MAX];
    int size = snprintf(filename, sizeof(filename), "%s%s", path, suffix);
    if (size < 0 || (size_t)size >= sizeof(filename)) {
        errno = ENAMETOOLONG;
        return -1;
    }
    return lock_file(filename, flags);
}

int lock_meter_priority(const char *lock_path)
{
    // A CGI that opens its own DSP connection passes this lock to its child.
    return lock_with_suffix(lock_path, ".manual", 0);
}

enum meter_result lock_failure(void)
{
    if (errno == EWOULDBLOCK || errno == EAGAIN)
        return METER_BUSY;
    perror("DSP meter lock");
    return METER_UNAVAILABLE;
}

int unix_address(struct sockaddr_un *address, const char *path)
{
    size_t length = strlen(path);
    if (length == 0 || length >= sizeof(address->sun_path)) {
        errno = length == 0 ? EINVAL : ENAMETOOLONG;
        return -1;
    }
    *address = (struct sockaddr_un){ .sun_family = AF_UNIX };
    memcpy(address->sun_path, path, length + 1);
    return 0;
}

int wait_local(int fd, short events, int64_t deadline)
{
    struct pollfd watcher = { .fd = fd, .events = events };
    for (;;) {
        if (stopping) {
            errno = EINTR;
            return -1;
        }
        int64_t now = monotonic_ms();
        if (now < 0)
            return -1;
        if (now >= deadline) {
            errno = ETIMEDOUT;
            return -1;
        }
        int result = poll(&watcher, 1, (int)(deadline - now));
        if (result > 0)
            return 0;
        if (result < 0 && errno != EINTR)
            return -1;
    }
}

static int connect_local(const struct sockaddr_un *address, int64_t deadline)
{
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0)
        return -1;
    if (connect(fd, (const struct sockaddr *)address, sizeof(*address)) == 0)
        return fd;
    if (errno == EINPROGRESS && wait_local(fd, POLLOUT, deadline) == 0) {
        int error;
        socklen_t size = sizeof(error);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0) {
            if (error == 0)
                return fd;
            errno = error;
        }
    }
    close_preserving_errno(fd);
    return -1;
}

ssize_t read_local(int fd, char *buffer, size_t size, int64_t deadline)
{
    while (wait_local(fd, POLLIN, deadline) == 0) {
        ssize_t count = recv(fd, buffer, size, 0);
        if (count >= 0 || (errno != EINTR && errno != EAGAIN))
            return count;
    }
    return -1;
}

int write_local(int fd, const char *buffer, size_t size, int64_t deadline)
{
    while (size > 0) {
        if (wait_local(fd, POLLOUT, deadline) < 0)
            return -1;
        ssize_t count = send(fd, buffer, size, MSG_NOSIGNAL);
        if (count < 0 && (errno == EINTR || errno == EAGAIN))
            continue;
        if (count <= 0)
            return -1;
        buffer += count;
        size -= (size_t)count;
    }
    return 0;
}

int begin_request(const char *path, char command, int64_t *deadline)
{
    struct sockaddr_un address;
    if (unix_address(&address, path) < 0)
        return -1;
    int64_t now = monotonic_ms();
    if (now < 0)
        return -1;
    *deadline = now + CLIENT_MS;
    int fd = connect_local(&address, *deadline);
    if (fd < 0 || write_local(fd, &command, 1, *deadline) == 0)
        return fd;
    if (errno == ENOENT || errno == ECONNREFUSED)
        errno = EIO;
    close_preserving_errno(fd);
    return -1;
}

int read_local_status(int fd, int64_t deadline)
{
    char status;
    ssize_t count = read_local(fd, &status, 1, deadline);
    if (count == 1)
        return (unsigned char)status;
    if (count == 0)
        errno = EPROTO;
    return -1;
}

bool connection_alive(int fd, short events)
{
    struct pollfd watcher = { .fd = fd, .events = events };
    return poll(&watcher, 1, 0) >= 0 && !(watcher.revents & (events | POLLHUP | POLLERR | POLLNVAL));
}

int remove_stale_socket(const struct sockaddr_un *address)
{
    const char *path = address->sun_path;
    struct stat info;
    if (lstat(path, &info) < 0)
        return errno == ENOENT ? 0 : -1;
    if (!S_ISSOCK(info.st_mode) || info.st_uid != geteuid()) {
        errno = EADDRINUSE;
        return -1;
    }
    int64_t now = monotonic_ms();
    if (now < 0)
        return -1;
    int probe = connect_local(address, now + LOCAL_IO_MS);
    if (probe >= 0) {
        close(probe);
        errno = EADDRINUSE;
        return -1;
    }
    return errno == ECONNREFUSED ? unlink(path) : -1;
}

int bind_local_listener(int listener, const struct sockaddr_un *address)
{
    mode_t previous_mask = umask(0177);
    int result = bind(listener, (const struct sockaddr *)address, sizeof(*address));
    int error = errno;
    umask(previous_mask);
    if (result < 0) {
        errno = error;
        return -1;
    }
    if (listen(listener, 8) == 0)
        return 0;

    error = errno;
    unlink(address->sun_path);
    errno = error;
    return -1;
}
