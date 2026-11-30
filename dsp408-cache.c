#define _GNU_SOURCE

#include "dsp408-cache.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static const char legacy_cache_magic[] = "FIR408\1";
static const char names_cache_magic[] = "FIR408\2";
static const char cache_magic[] = "FIR408\3";

// Store the state, little-endian time, raw configuration and presets, and FNV-1a checksum without padding.
enum {
    STATE_OFFSET = sizeof(cache_magic),
    TIME_OFFSET = STATE_OFFSET + 1,
    CONFIG_OFFSET = TIME_OFFSET + 8,
    PRESET_MASK_OFFSET = CONFIG_OFFSET + FIR_CONFIG_SIZE,
    PRESET_NAMES_OFFSET = PRESET_MASK_OFFSET + 4,
    ACTIVE_SLOT_OFFSET = PRESET_NAMES_OFFSET + PRESET_COUNT * PRESET_NAME_SIZE,
    FLAGS_KNOWN_OFFSET = ACTIVE_SLOT_OFFSET + 1,
    OCCUPIED_OFFSET = FLAGS_KNOWN_OFFSET + 1,
    CHECKSUM_OFFSET = OCCUPIED_OFFSET + 4,
    CHECKSUM_SIZE = 4,
    LEGACY_CACHE_SIZE = PRESET_MASK_OFFSET + CHECKSUM_SIZE,
    NAMES_CACHE_SIZE = ACTIVE_SLOT_OFFSET + CHECKSUM_SIZE,
    CACHE_SIZE = CHECKSUM_OFFSET + CHECKSUM_SIZE
};

static uint64_t read_le(const uint8_t *data, size_t size)
{
    uint64_t value = 0;
    for (size_t i = 0; i < size; i++)
        value |= (uint64_t)data[i] << (8 * i);
    return value;
}

static void write_le(uint8_t *data, size_t size, uint64_t value)
{
    for (size_t i = 0; i < size; i++)
        data[i] = (uint8_t)(value >> (8 * i));
}

static uint32_t cache_checksum(const uint8_t *data, size_t size)
{
    uint32_t hash = UINT32_C(2166136261);
    for (size_t i = 0; i < size; i++)
        hash = (hash ^ data[i]) * UINT32_C(16777619);
    return hash;
}

static int cache_path(char path[PATH_MAX], const char *socket_path, const char *suffix)
{
    if (*socket_path == '\0') {
        errno = EINVAL;
        return -1;
    }
    int length = snprintf(path, PATH_MAX, "%s.state%s", socket_path, suffix);
    if (length < 0 || length >= PATH_MAX) {
        errno = ENAMETOOLONG;
        return -1;
    }
    return 0;
}

static int close_with_error(int fd, int error)
{
    close(fd);
    errno = error;
    return -1;
}

int dsp_refresh_pending(const char *socket_path)
{
    char path[PATH_MAX];
    if (cache_path(path, socket_path, ".refresh") < 0)
        return -1;
    struct stat info;
    if (lstat(path, &info) == 0)
        return 1;
    return errno == ENOENT ? 0 : -1;
}

int set_dsp_refresh_pending(const char *socket_path, bool pending)
{
    char path[PATH_MAX];
    if (cache_path(path, socket_path, ".refresh") < 0)
        return -1;
    if (!pending)
        return unlink(path) == 0 || errno == ENOENT ? 0 : -1;

    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0)
        return errno == EEXIST ? 0 : -1;
    close(fd);
    return 0;
}

int load_dsp_cache(const char *socket_path, struct dsp_cache *cache)
{
    char path[PATH_MAX];
    if (cache_path(path, socket_path, "") < 0)
        return -1;
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0)
        return -1;
    struct stat info;
    if (fstat(fd, &info) < 0)
        return close_with_error(fd, errno);
    if (!S_ISREG(info.st_mode) || info.st_uid != geteuid() || (info.st_mode & 0777) != 0600)
        return close_with_error(fd, EACCES);
    if (info.st_size != CACHE_SIZE && info.st_size != NAMES_CACHE_SIZE && info.st_size != LEGACY_CACHE_SIZE)
        return close_with_error(fd, EINVAL);
    bool has_presets = info.st_size != LEGACY_CACHE_SIZE;
    size_t size = (size_t)info.st_size;
    FILE *file = fdopen(fd, "rb");
    if (file == NULL)
        return close_with_error(fd, errno);
    uint8_t data[CACHE_SIZE];
    bool complete = fread(data, 1, size, file) == size && fgetc(file) == EOF;
    int error = complete ? 0 : EINVAL;
    if (ferror(file))
        error = errno;
    if (fclose(file) == EOF && error == 0)
        error = errno;
    if (error != 0) {
        errno = error;
        return -1;
    }

    bool has_metadata = size == CACHE_SIZE;
    const char *magic = has_metadata ? cache_magic : has_presets ? names_cache_magic : legacy_cache_magic;
    size_t checksum_offset = size - CHECKSUM_SIZE;
    uint32_t slots = has_presets ? (uint32_t)read_le(data + PRESET_MASK_OFFSET, 4) : 0;
    uint64_t timestamp = read_le(data + TIME_OFFSET, 8);
    uint32_t occupied = has_metadata ? (uint32_t)read_le(data + OCCUPIED_OFFSET, 4) : 0;
    if (has_metadata && (data[ACTIVE_SLOT_OFFSET] > PRESET_COUNT + 1 || data[FLAGS_KNOWN_OFFSET] > 1 ||
                         (occupied & ~PRESET_ALL_SLOTS))) {
        errno = EINVAL;
        return -1;
    }
    if (memcmp(data, magic, sizeof(cache_magic)) != 0 || data[STATE_OFFSET] > DSP_CACHE_OFFLINE ||
        timestamp > INT64_MAX || (data[STATE_OFFSET] == DSP_CACHE_READY && timestamp == 0) ||
        (slots & ~PRESET_ALL_SLOTS) != 0 ||
        read_le(data + checksum_offset, CHECKSUM_SIZE) != cache_checksum(data, checksum_offset)) {
        errno = EINVAL;
        return -1;
    }
    cache->state = (enum dsp_cache_state)data[STATE_OFFSET];
    cache->recorded_at_ms = (int64_t)timestamp;
    memcpy(cache->config, data + CONFIG_OFFSET, FIR_CONFIG_SIZE);
    cache->presets.slots = slots;
    cache->presets.active_plus_one = has_metadata ? data[ACTIVE_SLOT_OFFSET] : 0;
    cache->presets.availability_known = has_metadata && data[FLAGS_KNOWN_OFFSET];
    cache->presets.occupied = occupied;
    if (has_presets)
        memcpy(cache->presets.names, data + PRESET_NAMES_OFFSET, sizeof(cache->presets.names));
    else
        memset(cache->presets.names, 0, sizeof(cache->presets.names));
    return 0;
}

int save_dsp_cache(const char *socket_path, const struct dsp_cache *cache)
{
    if ((unsigned)cache->state > DSP_CACHE_OFFLINE || cache->presets.active_plus_one > PRESET_COUNT + 1 ||
        ((cache->presets.slots | cache->presets.occupied) & ~PRESET_ALL_SLOTS) != 0 ||
        (cache->state == DSP_CACHE_READY && cache->recorded_at_ms <= 0)) {
        errno = EINVAL;
        return -1;
    }
    char path[PATH_MAX], temporary[PATH_MAX];
    if (cache_path(path, socket_path, "") < 0 || cache_path(temporary, socket_path, ".XXXXXX") < 0)
        return -1;

    uint8_t data[CACHE_SIZE] = {0};
    memcpy(data, cache_magic, sizeof(cache_magic));
    data[STATE_OFFSET] = (uint8_t)cache->state;
    if (cache->recorded_at_ms > 0) {
        write_le(data + TIME_OFFSET, 8, (uint64_t)cache->recorded_at_ms);
        memcpy(data + CONFIG_OFFSET, cache->config, FIR_CONFIG_SIZE);
    }
    write_le(data + PRESET_MASK_OFFSET, 4, cache->presets.slots);
    memcpy(data + PRESET_NAMES_OFFSET, cache->presets.names, sizeof(cache->presets.names));
    data[ACTIVE_SLOT_OFFSET] = cache->presets.active_plus_one;
    data[FLAGS_KNOWN_OFFSET] = cache->presets.availability_known;
    write_le(data + OCCUPIED_OFFSET, 4, cache->presets.occupied);
    write_le(data + CHECKSUM_OFFSET, CHECKSUM_SIZE, cache_checksum(data, CHECKSUM_OFFSET));

    int fd = mkostemp(temporary, O_CLOEXEC);
    if (fd < 0)
        return -1;
    FILE *file = fchmod(fd, 0600) == 0 ? fdopen(fd, "wb") : NULL;
    int error;
    if (file == NULL) {
        error = errno;
        close(fd);
    } else {
        error = fwrite(data, 1, sizeof(data), file) == sizeof(data) ? 0 : errno;
        if (fclose(file) == EOF && error == 0)
            error = errno;
    }
    if (error == 0 && rename(temporary, path) == 0)
        return 0;
    if (error == 0)
        error = errno;
    unlink(temporary);
    errno = error;
    return -1;
}

int64_t dsp_wall_time_ms(void)
{
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now) < 0)
        return -1;
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}
