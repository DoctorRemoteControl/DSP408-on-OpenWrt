#define _POSIX_C_SOURCE 200809L

#include "dsp408-accounts.h"
#include "dsp408.h"

#include <arpa/inet.h>
#include <crypt.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define SESSION_COOKIE "dsp408_session"
#define BOOTSTRAP_USER "dsp"

enum {
    USER_LIMIT = 32, AREA_LIMIT = 32, SESSION_LIMIT = 64, SESSIONS_PER_USER = 8,
    SESSION_SECONDS = 12 * 60 * 60, FORM_LIMIT = 2048, COOKIE_LIMIT = 4096,
    NAME_LIMIT = 80, PASSWORD_LIMIT = 256, HASH_LIMIT = 128, LINE_LIMIT = 384,
    BOOTSTRAP_FILE_LIMIT = 4096, LOGIN_WINDOW = 60, LOGIN_LIMIT = 8, LOGIN_ADDRESS_LIMIT = 64
};

static const char account_file[] = "accounts.tsv";
static const char session_file[] = "sessions.tsv";
static const char attempts_file[] = "login-attempts.tsv";
static const char hash_alphabet[] = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
static const char *const role_names[] = { "admin", "tech", "volume", "read" };

struct user {
    char username[33], area[25], revision[SHA256_HEX_SIZE + 1], hash[HASH_LIMIT + 1];
    enum dsp_account_role role;
    bool enabled;
};

struct area {
    char id[25], name[NAME_LIMIT + 1], device[25], channels[121];
    double min_gain, max_gain;
    unsigned channel_mask;
};

struct account_session {
    char digest[SHA256_HEX_SIZE + 1], username[33], revision[SHA256_HEX_SIZE + 1];
    intmax_t expires;
};

struct store {
    int base, runtime, lock;
    size_t user_count, area_count, session_count;
    struct user users[USER_LIMIT + 1];
    struct area areas[AREA_LIMIT];
    struct account_session sessions[SESSION_LIMIT];
};

struct principal {
    struct user *user;
    struct area *area;
};

struct login_attempt {
    char source[SHA256_HEX_SIZE + 1];
    intmax_t start;
    unsigned count;
};

struct login_attempts {
    size_t size;
    struct login_attempt entries[LOGIN_ADDRESS_LIMIT];
};

static bool ascii_digit(char byte)
{
    return byte >= '0' && byte <= '9';
}

static bool lowercase(char byte)
{
    return byte >= 'a' && byte <= 'z';
}

static bool identifier_alnum(char byte, bool username)
{
    return ascii_digit(byte) || lowercase(byte) || (username && byte >= 'A' && byte <= 'Z');
}

static bool identifier(const char *value, bool username)
{
    size_t length = strnlen(value, username ? 33 : 25);
    if (!length || length > (username ? 32u : 24u) || !identifier_alnum(value[0], username))
        return false;
    for (size_t i = 1; i < length; i++) {
        char byte = value[i];
        if (!identifier_alnum(byte, username) && byte != '-' && !(username && (byte == '_' || byte == '.')))
            return false;
    }
    return true;
}

static bool printable_name(const char *value)
{
    size_t length = strnlen(value, NAME_LIMIT + 1);
    if (!length || length > NAME_LIMIT)
        return false;
    for (const unsigned char *p = (const unsigned char *)value; *p;) {
        unsigned start = *p++, count, code;
        if (start < 0x80) {
            if (start < 0x20 || start == 0x7f)
                return false;
            continue;
        }
        if (start >= 0xc2 && start <= 0xdf) {
            count = 1;
            code = start & 0x1f;
        } else if (start >= 0xe0 && start <= 0xef) {
            count = 2;
            code = start & 0x0f;
        } else if (start >= 0xf0 && start <= 0xf4) {
            count = 3;
            code = start & 0x07;
        } else {
            return false;
        }
        for (unsigned i = 0; i < count; i++) {
            if ((*p & 0xc0) != 0x80)
                return false;
            code = (code << 6) | (*p++ & 0x3f);
        }
        if (code < 0xa0 || (count >= 2 && code < 0x800) || (count == 3 && code < 0x10000) ||
            (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff)
            return false;
    }
    return true;
}

static bool csv_contains(const char *list, const char *value)
{
    size_t length = strlen(value);
    for (const char *entry = list; ; ) {
        size_t size = strcspn(entry, ",");
        if (size == length && !memcmp(entry, value, length))
            return true;
        if (!entry[size])
            return false;
        entry += size + 1;
    }
}

static bool configured_device(const char *device)
{
    const char *allowed = getenv("DSP408_ALLOWED_DEVICES");
    return !allowed || csv_contains(allowed, device);
}

static bool parse_channels(const char *value, unsigned *mask)
{
    if (!strcmp(value, "*")) {
        *mask = (1u << CHANNEL_COUNT) - 1;
        return true;
    }
    unsigned found = 0;
    for (const char *entry = value; ; ) {
        size_t length = strcspn(entry, ",");
        unsigned index = 0;
        while (index < CHANNEL_COUNT && (strlen(channels[index]) != length || memcmp(entry, channels[index], length)))
            index++;
        if (index == CHANNEL_COUNT || (found & (1u << index)))
            return false;
        found |= 1u << index;
        if (!entry[length])
            break;
        entry += length + 1;
    }
    *mask = found;
    return true;
}

static bool parse_gain(const char *value, double *gain)
{
    char *end;
    if (!*value || strnlen(value, 32) == 32 || value[strspn(value, "0123456789+-.eE")])
        return false;
    errno = 0;
    double number = strtod(value, &end);
    if (errno || *end || !isfinite(number) || number < -60 || number > 12)
        return false;
    *gain = number;
    return true;
}

static bool parse_area(struct area *area, const char *id, const char *name, const char *device,
                       const char *channel_list, const char *minimum, const char *maximum)
{
    if (!identifier(id, false) || !identifier(device, false) || !printable_name(name) ||
        strnlen(channel_list, sizeof(area->channels)) == sizeof(area->channels) ||
        !parse_channels(channel_list, &area->channel_mask) || !parse_gain(minimum, &area->min_gain) ||
        !parse_gain(maximum, &area->max_gain) || area->min_gain > area->max_gain)
        return false;
    strcpy(area->id, id);
    strcpy(area->name, name);
    strcpy(area->device, device);
    strcpy(area->channels, channel_list);
    return true;
}

static bool area_allows_role(const struct area *area, enum dsp_account_role role)
{
    if (role == DSP_ROLE_ADMIN)
        return area == NULL;
    if (!area || !configured_device(area->device))
        return false;
    if (role == DSP_ROLE_TECH)
        return !strcmp(area->channels, "*");
    if (role == DSP_ROLE_VOLUME)
        return !(area->channel_mask & ((1u << OUT_1) - 1));
    return role == DSP_ROLE_READ;
}

static bool parse_role(const char *value, enum dsp_account_role *role)
{
    for (size_t i = 0; i < sizeof(role_names) / sizeof(*role_names); i++) {
        if (!strcmp(value, role_names[i])) {
            *role = (enum dsp_account_role)i;
            return true;
        }
    }
    return false;
}

static bool valid_digest(const char *value)
{
    return strlen(value) == SHA256_HEX_SIZE && strspn(value, "0123456789abcdef") == SHA256_HEX_SIZE;
}

static bool valid_password_hash(const char *hash)
{
    if (strncmp(hash, "$6$", 3))
        return false;
    const char *salt = hash + 3;
    if (!strncmp(salt, "rounds=", 7)) {
        const char *digits = salt + 7;
        size_t length = strspn(digits, "0123456789");
        if (!length || length > 7 || digits[length] != '$')
            return false;
        unsigned long rounds = strtoul(digits, NULL, 10);
        if (rounds < 1000 || rounds > 1000000)
            return false;
        salt = digits + length + 1;
    }
    const char *separator = strchr(salt, '$');
    if (!separator || separator - salt > 16)
        return false;
    for (const char *byte = salt; byte < separator; byte++) {
        if (*byte < '!' || *byte > '~' || *byte == ':')
            return false;
    }
    return strlen(separator + 1) == 86 && strspn(separator + 1, hash_alphabet) == 86;
}

static bool random_bytes(uint8_t *buffer, size_t count)
{
    while (count) {
        ssize_t size = getrandom(buffer, count, GRND_NONBLOCK);
        if (size <= 0) {
            if (size < 0 && errno == EINTR)
                continue;
            return false;
        }
        buffer += size;
        count -= (size_t)size;
    }
    return true;
}

static bool random_digest(char value[SHA256_HEX_SIZE + 1])
{
    static const char hex[] = "0123456789abcdef";
    uint8_t bytes[SHA256_HEX_SIZE / 2];
    if (!random_bytes(bytes, sizeof(bytes)))
        return false;
    for (size_t i = 0; i < sizeof(bytes); i++) {
        value[2 * i] = hex[bytes[i] >> 4];
        value[2 * i + 1] = hex[bytes[i] & 15];
    }
    value[SHA256_HEX_SIZE] = '\0';
    return true;
}

static bool make_password_hash(const char *password, char hash[HASH_LIMIT + 1])
{
    uint8_t bytes[16];
    if (!random_bytes(bytes, sizeof(bytes)))
        return false;
    char salt[3 + sizeof(bytes) + 2] = "$6$";
    for (size_t i = 0; i < sizeof(bytes); i++)
        salt[3 + i] = hash_alphabet[bytes[i] & 63];
    salt[3 + sizeof(bytes)] = '$';
    const char *result = crypt(password, salt);
    if (!result || !valid_password_hash(result))
        return false;
    strcpy(hash, result);
    return true;
}

static bool constant_equal(const char *left, const char *right, size_t length)
{
    unsigned differences = 0;
    for (size_t i = 0; i < length; i++)
        differences |= (unsigned char)left[i] ^ (unsigned char)right[i];
    return differences == 0;
}

static bool password_matches(const char *password, const char *hash)
{
    const char *result = crypt(password, hash);
    size_t length = strlen(hash);
    return result && strlen(result) == length && constant_equal(result, hash, length);
}

static struct user *find_user(struct store *store, const char *username)
{
    for (size_t i = 0; i < store->user_count; i++) {
        if (!strcmp(store->users[i].username, username))
            return &store->users[i];
    }
    return NULL;
}

static struct area *find_area(struct store *store, const char *id)
{
    if (*id) {
        for (size_t i = 0; i < store->area_count; i++) {
            if (!strcmp(store->areas[i].id, id))
                return &store->areas[i];
        }
    }
    return NULL;
}

static void close_store(const struct store *store)
{
    if (store->lock >= 0)
        close(store->lock);
    if (store->base >= 0)
        close(store->base);
    if (store->runtime >= 0)
        close(store->runtime);
}

static int open_directory(const char *path)
{
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_DIRECTORY);
    struct stat status;
    if (fd >= 0 && (fstat(fd, &status) || status.st_uid != geteuid() || (status.st_mode & 0022))) {
        close(fd);
        fd = -1;
    }
    return fd;
}

static bool private_file(int fd, struct stat *status)
{
    return fstat(fd, status) == 0 && S_ISREG(status->st_mode) && status->st_uid == geteuid() &&
        status->st_nlink == 1 && (status->st_mode & 0777) == 0600;
}

static bool lock_store(struct store *store, const char *base, const char *runtime, bool write)
{
    store->base = open_directory(base);
    store->runtime = open_directory(runtime);
    if (store->base < 0 || store->runtime < 0)
        return false;
    store->lock = openat(store->runtime, ".accounts.lock", O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
    struct stat status;
    if (store->lock < 0 || !private_file(store->lock, &status))
        return false;
    int result;
    do {
        result = flock(store->lock, write ? LOCK_EX : LOCK_SH);
    } while (result < 0 && errno == EINTR);
    return result == 0;
}

static bool open_read(int directory, const char *path, off_t limit, bool optional, FILE **file)
{
    *file = NULL;
    int fd = openat(directory, path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0)
        return optional && errno == ENOENT;
    struct stat status;
    if (private_file(fd, &status) && status.st_size <= limit)
        *file = fdopen(fd, "r");
    if (!*file)
        close(fd);
    return *file != NULL;
}

static int read_line(FILE *file, char line[LINE_LIMIT])
{
    if (!fgets(line, LINE_LIMIT, file))
        return ferror(file) ? -1 : 0;
    char *end = strchr(line, '\n');
    if (!end)
        return -1;
    *end = '\0';
    return 1;
}

static bool fields_in_line(char *line, char **fields, size_t count)
{
    for (size_t i = 0; i < count; i++) {
        fields[i] = line;
        char *end = strchr(line, '\t');
        if (!end)
            return i + 1 == count;
        *end = '\0';
        line = end + 1;
    }
    return false;
}

static bool load_bootstrap(struct store *store)
{
    FILE *file;
    if (!open_read(store->base, "httpd.auth", BOOTSTRAP_FILE_LIMIT, false, &file))
        return false;
    struct user *user = &store->users[0];
    const char prefix[] = "/:" BOOTSTRAP_USER ":";
    char line[LINE_LIMIT];
    int result;
    while ((result = read_line(file, line)) > 0) {
        if (strncmp(line, prefix, sizeof(prefix) - 1))
            continue;
        const char *hash = line + sizeof(prefix) - 1;
        if (user->hash[0] || !valid_password_hash(hash)) {
            result = -1;
            break;
        }
        strcpy(user->hash, hash);
    }
    fclose(file);
    if (result < 0 || !user->hash[0])
        return false;
    strcpy(user->username, BOOTSTRAP_USER);
    user->role = DSP_ROLE_ADMIN;
    user->enabled = true;
    sha256_hex((const uint8_t *)user->hash, strlen(user->hash), user->revision);
    store->user_count = 1;
    return true;
}

static bool load_account_line(struct store *store, char *line)
{
    char *fields[7];
    if (!fields_in_line(line, fields, sizeof(fields) / sizeof(*fields)))
        return false;
    if (!strcmp(fields[0], "area")) {
        if (store->area_count == AREA_LIMIT || find_area(store, fields[1]) ||
            !parse_area(&store->areas[store->area_count], fields[1], fields[2], fields[3], fields[4], fields[5], fields[6]))
            return false;
        store->area_count++;
        return true;
    }
    if (strcmp(fields[0], "user") || store->user_count == USER_LIMIT + 1 ||
        !identifier(fields[1], true) || find_user(store, fields[1]))
        return false;
    struct user *user = &store->users[store->user_count];
    if (!parse_role(fields[2], &user->role) ||
        (user->role == DSP_ROLE_ADMIN ? *fields[3] != '\0' : !identifier(fields[3], false)) ||
        (strcmp(fields[4], "0") && strcmp(fields[4], "1")) || !valid_digest(fields[5]) || !valid_password_hash(fields[6]))
        return false;
    strcpy(user->username, fields[1]);
    strcpy(user->area, fields[3]);
    user->enabled = fields[4][0] == '1';
    strcpy(user->revision, fields[5]);
    strcpy(user->hash, fields[6]);
    store->user_count++;
    return true;
}

static bool load_accounts(struct store *store)
{
    FILE *file;
    if (!load_bootstrap(store) || !open_read(store->base, account_file, (USER_LIMIT + AREA_LIMIT) * LINE_LIMIT, true, &file))
        return false;
    if (!file)
        return true;
    char line[LINE_LIMIT];
    int result;
    while ((result = read_line(file, line)) > 0) {
        if (!load_account_line(store, line)) {
            result = -1;
            break;
        }
    }
    fclose(file);
    return result == 0;
}

static bool load_sessions(struct store *store)
{
    FILE *file;
    if (!open_read(store->runtime, session_file, SESSION_LIMIT * LINE_LIMIT, true, &file))
        return false;
    if (!file)
        return true;
    char line[LINE_LIMIT], *fields[4];
    int result;
    while ((result = read_line(file, line)) > 0) {
        if (store->session_count == SESSION_LIMIT || !fields_in_line(line, fields, 4) ||
            !valid_digest(fields[0]) || !identifier(fields[1], true) || !valid_digest(fields[2]) ||
            !*fields[3] || fields[3][strspn(fields[3], "0123456789")]) {
            result = -1;
            break;
        }
        errno = 0;
        intmax_t expires = strtoimax(fields[3], NULL, 10);
        if (expires <= 0 || errno) {
            result = -1;
            break;
        }
        struct account_session *session = &store->sessions[store->session_count++];
        strcpy(session->digest, fields[0]);
        strcpy(session->username, fields[1]);
        strcpy(session->revision, fields[2]);
        session->expires = expires;
    }
    fclose(file);
    return result == 0;
}

static FILE *open_update(int directory, const char *temporary)
{
    if (unlinkat(directory, temporary, 0) && errno != ENOENT)
        return NULL;
    int fd = openat(directory, temporary, O_WRONLY | O_CLOEXEC | O_NOFOLLOW | O_CREAT | O_EXCL, 0600);
    if (fd < 0)
        return NULL;
    FILE *file = fdopen(fd, "w");
    if (!file) {
        close(fd);
        unlinkat(directory, temporary, 0);
    }
    return file;
}

static bool finish_update(int directory, FILE *file, const char *temporary, const char *path)
{
    bool saved = !ferror(file) && fflush(file) == 0 && fsync(fileno(file)) == 0;
    if (fclose(file) || !saved || renameat(directory, temporary, directory, path)) {
        unlinkat(directory, temporary, 0);
        return false;
    }
    return fsync(directory) == 0;
}

static bool save_accounts(const struct store *store)
{
    const char temporary[] = ".accounts.tmp";
    FILE *file = open_update(store->base, temporary);
    if (!file)
        return false;
    for (size_t i = 0; i < store->area_count; i++) {
        const struct area *area = &store->areas[i];
        fprintf(file, "area\t%s\t%s\t%s\t%s\t%.17g\t%.17g\n", area->id, area->name, area->device,
                area->channels, area->min_gain, area->max_gain);
    }
    for (size_t i = 1; i < store->user_count; i++) {
        const struct user *user = &store->users[i];
        fprintf(file, "user\t%s\t%s\t%s\t%d\t%s\t%s\n", user->username, role_names[user->role], user->area,
                user->enabled, user->revision, user->hash);
    }
    return finish_update(store->base, file, temporary, account_file);
}

static bool save_sessions(const struct store *store)
{
    const char temporary[] = ".sessions.tmp";
    FILE *file = open_update(store->runtime, temporary);
    if (!file)
        return false;
    for (size_t i = 0; i < store->session_count; i++) {
        const struct account_session *session = &store->sessions[i];
        fprintf(file, "%s\t%s\t%s\t%" PRIdMAX "\n", session->digest, session->username, session->revision, session->expires);
    }
    return finish_update(store->runtime, file, temporary, session_file);
}

static void login_source(char key[SHA256_HEX_SIZE + 1])
{
    const char *remote = getenv("REMOTE_ADDR");
    char numeric[INET6_ADDRSTRLEN];
    struct in6_addr ipv6;
    struct in_addr ipv4;
    if (remote) {
        size_t length = strcspn(remote, "%");
        if (length < sizeof(numeric)) {
            memcpy(numeric, remote, length);
            numeric[length] = '\0';
            if (inet_pton(AF_INET, numeric, &ipv4) == 1) {
                sha256_hex((const uint8_t *)&ipv4, sizeof(ipv4), key);
                return;
            }
            if (inet_pton(AF_INET6, numeric, &ipv6) == 1) {
                bool mapped = IN6_IS_ADDR_V4MAPPED(&ipv6);
                sha256_hex(mapped ? ipv6.s6_addr + 12 : ipv6.s6_addr, mapped ? sizeof(ipv4) : sizeof(ipv6), key);
                return;
            }
        }
    }
    sha256_hex((const uint8_t *)"", 0, key);
}

static bool load_login_attempts(int runtime, struct login_attempts *attempts, intmax_t now)
{
    FILE *file;
    if (!open_read(runtime, attempts_file, LOGIN_ADDRESS_LIMIT * LINE_LIMIT, true, &file))
        return false;
    if (!file)
        return true;
    char line[LINE_LIMIT], *fields[3];
    int result;
    size_t records = 0;
    while ((result = read_line(file, line)) > 0) {
        if (++records > LOGIN_ADDRESS_LIMIT || !fields_in_line(line, fields, 3) || !valid_digest(fields[0]) ||
            !*fields[1] || fields[1][strspn(fields[1], "0123456789")] ||
            !*fields[2] || strlen(fields[2]) != 1 || fields[2][0] < '1' || fields[2][0] > '0' + LOGIN_LIMIT) {
            result = -1;
            break;
        }
        errno = 0;
        intmax_t start = strtoimax(fields[1], NULL, 10);
        if (errno) {
            result = -1;
            break;
        }
        if (start > now || now - start >= LOGIN_WINDOW)
            continue;
        struct login_attempt *entry = &attempts->entries[attempts->size++];
        strcpy(entry->source, fields[0]);
        entry->start = start;
        entry->count = (unsigned)(fields[2][0] - '0');
    }
    fclose(file);
    return result == 0;
}

static bool save_login_attempts(int runtime, const struct login_attempts *attempts)
{
    const char temporary[] = ".login-attempts.tmp";
    FILE *file = open_update(runtime, temporary);
    if (!file)
        return false;
    for (size_t i = 0; i < attempts->size; i++) {
        const struct login_attempt *entry = &attempts->entries[i];
        if (entry->count)
            fprintf(file, "%s\t%" PRIdMAX "\t%u\n", entry->source, entry->start, entry->count);
    }
    return finish_update(runtime, file, temporary, attempts_file);
}

// Reserve an attempt before crypt, including checks that are still in flight.
// The return value is remaining wait in seconds, zero after reserving, or -1 on I/O error.
static int reserve_login_attempt(int runtime, const char *source, intmax_t now, intmax_t *start)
{
    struct login_attempts attempts = {0};
    if (!load_login_attempts(runtime, &attempts, now))
        return -1;
    int retry = LOGIN_WINDOW;
    struct login_attempt *entry = NULL;
    for (size_t i = 0; i < attempts.size; i++) {
        struct login_attempt *tracked = &attempts.entries[i];
        int remaining = LOGIN_WINDOW - (int)(now - tracked->start);
        if (!strcmp(tracked->source, source)) {
            if (tracked->count == LOGIN_LIMIT)
                return remaining;
            entry = tracked;
            break;
        }
        if (remaining < retry)
            retry = remaining;
    }
    if (!entry) {
        if (attempts.size == LOGIN_ADDRESS_LIMIT)
            return retry;
        entry = &attempts.entries[attempts.size++];
        strcpy(entry->source, source);
        entry->start = now;
    }
    entry->count++;
    *start = entry->start;
    return save_login_attempts(runtime, &attempts) ? 0 : -1;
}

static bool restore_login_attempt(int runtime, const char *source, intmax_t start, intmax_t now)
{
    if (now - start >= LOGIN_WINDOW)
        return true;
    struct login_attempts attempts = {0};
    if (!load_login_attempts(runtime, &attempts, now))
        return false;
    for (size_t i = 0; i < attempts.size; i++) {
        struct login_attempt *entry = &attempts.entries[i];
        if (entry->start == start && !strcmp(entry->source, source)) {
            entry->count--;
            return save_login_attempts(runtime, &attempts);
        }
    }
    return true;
}

static bool cookie_digest(const char *cookie, char digest[SHA256_HEX_SIZE + 1])
{
    if (!cookie || strnlen(cookie, COOKIE_LIMIT + 1) > COOKIE_LIMIT)
        return false;
    char token[SHA256_HEX_SIZE + 1];
    bool found = false;
    for (const char *part = cookie; *part;) {
        part += strspn(part, " \t");
        size_t size = strcspn(part, ";");
        const char *end = part + size, *value = memchr(part, '=', size);
        if (value) {
            const char *name_end = value++;
            while (name_end > part && (name_end[-1] == ' ' || name_end[-1] == '\t'))
                name_end--;
            if (name_end - part == sizeof(SESSION_COOKIE) - 1 && !memcmp(part, SESSION_COOKIE, sizeof(SESSION_COOKIE) - 1)) {
                while (value < end && (*value == ' ' || *value == '\t'))
                    value++;
                while (end > value && (end[-1] == ' ' || end[-1] == '\t'))
                    end--;
                if (found || end - value != SHA256_HEX_SIZE)
                    return false;
                memcpy(token, value, SHA256_HEX_SIZE);
                token[SHA256_HEX_SIZE] = '\0';
                if (!valid_digest(token))
                    return false;
                found = true;
            }
        }
        part += size;
        if (*part)
            part++;
    }
    if (found)
        sha256_hex((const uint8_t *)token, SHA256_HEX_SIZE, digest);
    return found;
}

static intmax_t session_time(void)
{
    struct timespec time;
    return clock_gettime(CLOCK_MONOTONIC, &time) == 0 ? (intmax_t)time.tv_sec : -1;
}

static struct principal current_principal(struct store *store, struct user *user)
{
    if (user && user->enabled) {
        struct area *area = find_area(store, user->area);
        if (area_allows_role(area, user->role))
            return (struct principal){user, area};
    }
    return (struct principal){0};
}

static struct principal session_principal(struct store *store, const struct account_session *session, intmax_t now)
{
    if (now >= 0 && session->expires > now && session->expires - now <= SESSION_SECONDS) {
        struct user *user = find_user(store, session->username);
        if (user && constant_equal(session->revision, user->revision, SHA256_HEX_SIZE))
            return current_principal(store, user);
    }
    return (struct principal){0};
}

static struct principal find_principal(struct store *store, const char *digest, intmax_t now)
{
    for (size_t i = 0; i < store->session_count; i++) {
        if (constant_equal(store->sessions[i].digest, digest, SHA256_HEX_SIZE))
            return session_principal(store, &store->sessions[i], now);
    }
    return (struct principal){0};
}

bool dsp_account_session(const char *base, const char *runtime, const char *cookie, struct dsp_account *account)
{
    char digest[SHA256_HEX_SIZE + 1];
    if (!cookie_digest(cookie, digest))
        return false;
    struct store store = {.base = -1, .runtime = -1, .lock = -1};
    struct principal principal = {0};
    if (lock_store(&store, base, runtime, false) && load_accounts(&store) && load_sessions(&store))
        principal = find_principal(&store, digest, session_time());
    if (principal.user) {
        *account = (struct dsp_account){.role = principal.user->role};
        strcpy(account->username, principal.user->username);
        if (principal.area) {
            strcpy(account->area, principal.area->id);
            strcpy(account->device, principal.area->device);
            strcpy(account->channels, principal.area->channels);
            account->min_gain = principal.area->min_gain;
            account->max_gain = principal.area->max_gain;
        }
    }
    close_store(&store);
    return principal.user != NULL;
}

enum field {
    FIELD_ACTION, FIELD_USERNAME, FIELD_PASSWORD, FIELD_ROLE, FIELD_AREA, FIELD_ENABLED, FIELD_ID, FIELD_NAME, FIELD_DEVICE, FIELD_CHANNELS, FIELD_MIN_GAIN, FIELD_MAX_GAIN, FIELD_COUNT
};

struct form {
    char body[FORM_LIMIT + 1];
    const char *values[FIELD_COUNT];
};

static unsigned hex_digit(char byte)
{
    if (ascii_digit(byte))
        return (unsigned)(byte - '0');
    if (byte >= 'A' && byte <= 'F')
        return (unsigned)(byte - 'A') + 10;
    if (byte >= 'a' && byte <= 'f')
        return (unsigned)(byte - 'a') + 10;
    return 16;
}

static bool decode_field(char *text)
{
    char *result = text;
    for (const char *byte = text; *byte; byte++) {
        if (*byte == '%') {
            if (!byte[1] || !byte[2])
                return false;
            unsigned high = hex_digit(byte[1]), low = hex_digit(byte[2]);
            if (high == 16 || low == 16 || !(high | low))
                return false;
            *result++ = (char)((high << 4) | low);
            byte += 2;
        } else {
            *result++ = *byte == '+' ? ' ' : *byte;
        }
    }
    *result = '\0';
    return true;
}

static bool form_content_type(const char *type)
{
    const char media[] = "application/x-www-form-urlencoded";
    if (!type || strncasecmp(type, media, sizeof(media) - 1))
        return false;
    type += sizeof(media) - 1;
    if (!*type)
        return true;
    if (*type++ != ';')
        return false;
    type += strspn(type, " \t");
    return !strcasecmp(type, "charset=UTF-8") || !strcasecmp(type, "charset=\"UTF-8\"");
}

static bool read_form(struct form *form)
{
    static const char *const fields[FIELD_COUNT] = {
        "action", "username", "password", "role", "area", "enabled", "id", "name", "device", "channels", "min_gain", "max_gain"
    };
    const char *length_text = getenv("CONTENT_LENGTH");
    if (!length_text || !strcmp(length_text, "0"))
        return true;
    if (!form_content_type(getenv("CONTENT_TYPE")) || !*length_text || strnlen(length_text, 5) == 5 ||
        length_text[strspn(length_text, "0123456789")])
        return false;
    size_t length = strtoul(length_text, NULL, 10);
    if (length > FORM_LIMIT || fread(form->body, 1, length, stdin) != length || memchr(form->body, '\0', length))
        return false;
    form->body[length] = '\0';
    char *entry = form->body;
    while (*entry) {
        char *next = strchr(entry, '&');
        if (next)
            *next++ = '\0';
        char *value = strchr(entry, '=');
        if (!value)
            return false;
        *value++ = '\0';
        if (!decode_field(entry) || !decode_field(value))
            return false;
        size_t field = 0;
        while (field < FIELD_COUNT && strcmp(fields[field], entry))
            field++;
        if (field == FIELD_COUNT || form->values[field])
            return false;
        form->values[field] = value;
        if (!next)
            break;
        entry = next;
    }
    return true;
}

static const char *field(const struct form *form, enum field field_index)
{
    return form->values[field_index] ? form->values[field_index] : "";
}

static void response_headers(const char *status)
{
    printf("Status: %s\r\nContent-Type: application/json; charset=utf-8\r\n"
           "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n", status);
}

static int error_response(const char *status, const char *message)
{
    response_headers(status);
    fputs("\r\n{\"error\":", stdout);
    print_json_string(message);
    puts("}");
    return 0;
}

static int storage_error(void)
{
    return error_response("503 Service Unavailable", "Account storage is unavailable.");
}

static int unauthorized(void)
{
    return error_response("401 Unauthorized", "Sign in to continue.");
}

static int method_not_allowed(bool post, bool get)
{
    response_headers("405 Method Not Allowed");
    printf("Allow: %s\r\n\r\n{\"error\":\"Method not allowed.\"}\n", post ? (get ? "GET, POST" : "POST") : "GET");
    return 0;
}

static void set_cookie(const char *token, unsigned max_age)
{
    printf("Set-Cookie: " SESSION_COOKIE "=%s; Path=/; Max-Age=%u; Secure; HttpOnly; SameSite=Strict\r\n", token, max_age);
}

static int mutation_response(bool saved, bool logout)
{
    if (!saved)
        return storage_error();
    response_headers("200 OK");
    if (logout)
        set_cookie("", 0);
    fputs("\r\n{\"ok\":true}\n", stdout);
    return 0;
}

static void print_area(const struct area *area)
{
    if (!area) {
        fputs("null", stdout);
        return;
    }
    fputs("{\"id\":", stdout);
    print_json_string(area->id);
    fputs(",\"name\":", stdout);
    print_json_string(area->name);
    fputs(",\"device\":", stdout);
    print_json_string(area->device);
    fputs(",\"channels\":", stdout);
    print_json_string(area->channels);
    printf(",\"min_gain\":%.17g,\"max_gain\":%.17g}", area->min_gain, area->max_gain);
}

static int session_response(struct principal principal, const char *token)
{
    response_headers("200 OK");
    if (token)
        set_cookie(token, SESSION_SECONDS);
    fputs("\r\n{\"username\":", stdout);
    print_json_string(principal.user->username);
    printf(",\"role\":\"%s\",\"area\":", role_names[principal.user->role]);
    print_area(principal.area);
    puts("}");
    return 0;
}

static int list_users(const struct store *store)
{
    response_headers("200 OK");
    fputs("\r\n{\"users\":[", stdout);
    for (size_t i = 0; i < store->user_count; i++) {
        const struct user *user = &store->users[i];
        printf("%s{\"username\":", i ? "," : "");
        print_json_string(user->username);
        printf(",\"role\":\"%s\",\"area\":", role_names[user->role]);
        if (user->area[0])
            print_json_string(user->area);
        else
            fputs("null", stdout);
        printf(",\"enabled\":%s,\"bootstrap\":%s}", user->enabled ? "true" : "false", i ? "false" : "true");
    }
    puts("]}");
    return 0;
}

static int list_areas(const struct store *store)
{
    response_headers("200 OK");
    fputs("\r\n{\"areas\":[", stdout);
    for (size_t i = 0; i < store->area_count; i++) {
        if (i)
            fputc(',', stdout);
        print_area(&store->areas[i]);
    }
    puts("]}");
    return 0;
}

static void remove_session(struct store *store, size_t index)
{
    store->session_count--;
    memmove(&store->sessions[index], &store->sessions[index + 1],
            (store->session_count - index) * sizeof(store->sessions[0]));
}

static void prune_sessions(struct store *store, const char *username, const char *old_digest, intmax_t now)
{
    size_t count = 0, oldest = SESSION_LIMIT;
    for (size_t i = 0; i < store->session_count;) {
        struct account_session *session = &store->sessions[i];
        if ((old_digest && constant_equal(old_digest, session->digest, SHA256_HEX_SIZE)) ||
            !session_principal(store, session, now).user) {
            remove_session(store, i);
            continue;
        }
        if (!strcmp(session->username, username)) {
            if (!count)
                oldest = i;
            count++;
        }
        i++;
    }
    if (count >= SESSIONS_PER_USER || (count && store->session_count == SESSION_LIMIT))
        remove_session(store, oldest);
}

static int issue_session(struct store *store, struct principal principal, const char *old_digest, intmax_t now)
{
    const char *username = principal.user->username;
    prune_sessions(store, username, old_digest, now);
    char token[SHA256_HEX_SIZE + 1];
    if (store->session_count == SESSION_LIMIT || !random_digest(token))
        return storage_error();
    struct account_session *session = &store->sessions[store->session_count++];
    sha256_hex((const uint8_t *)token, SHA256_HEX_SIZE, session->digest);
    strcpy(session->username, username);
    strcpy(session->revision, principal.user->revision);
    session->expires = now + SESSION_SECONDS;
    if (!save_sessions(store))
        return storage_error();
    return session_response(principal, token);
}

static int sign_in(const char *base, const char *runtime, const struct form *form, const char *old_digest)
{
    const char *username = field(form, FIELD_USERNAME), *password = field(form, FIELD_PASSWORD);
    if (!identifier(username, true) || !*password || strnlen(password, PASSWORD_LIMIT + 1) > PASSWORD_LIMIT)
        return error_response("400 Bad Request", "Provide a valid username and password.");

    char source[SHA256_HEX_SIZE + 1];
    login_source(source);
    struct store store = {.base = -1, .runtime = -1, .lock = -1};
    intmax_t start = 0, now;
    int retry = -1;
    struct user snapshot = {0};
    bool active = false;
    if (lock_store(&store, base, runtime, true) && load_accounts(&store) && (now = session_time()) >= 0) {
        retry = reserve_login_attempt(store.runtime, source, now, &start);
        if (!retry) {
            struct principal principal = current_principal(&store, find_user(&store, username));
            active = principal.user != NULL;
            snapshot = active ? *principal.user : store.users[0];
        }
    }
    close_store(&store);
    if (retry < 0)
        return storage_error();
    if (retry > 0) {
        response_headers("429 Too Many Requests");
        printf("Retry-After: %d\r\n\r\n{\"error\":\"Too many sign-in attempts. Try again shortly.\"}\n", retry);
        return 0;
    }
    if (!password_matches(password, snapshot.hash) || !active)
        return error_response("401 Unauthorized", "Invalid username or password.");

    // Verify that the credentials and permissions still match after the unlocked password check.
    store = (struct store){.base = -1, .runtime = -1, .lock = -1};
    int result;
    if (!lock_store(&store, base, runtime, true) || !load_accounts(&store) || !load_sessions(&store) ||
        (now = session_time()) < 0 ||
        !restore_login_attempt(store.runtime, source, start, now)) {
        result = storage_error();
    } else {
        struct principal principal = current_principal(&store, find_user(&store, username));
        if (!principal.user || !constant_equal(snapshot.revision, principal.user->revision, SHA256_HEX_SIZE))
            result = error_response("401 Unauthorized", "Invalid username or password.");
        else
            result = issue_session(&store, principal, old_digest, now);
    }
    close_store(&store);
    return result;
}

static int logout(struct store *store, const char *digest)
{
    if (digest) {
        for (size_t i = 0; i < store->session_count; i++) {
            if (constant_equal(store->sessions[i].digest, digest, SHA256_HEX_SIZE)) {
                remove_session(store, i);
                return mutation_response(save_sessions(store), true);
            }
        }
    }
    return mutation_response(true, true);
}

static int update_user(struct store *store, const struct form *form)
{
    const char *username = field(form, FIELD_USERNAME), *action = field(form, FIELD_ACTION);
    if (!identifier(username, true))
        return error_response("400 Bad Request", "Invalid username.");
    if (!strcmp(username, BOOTSTRAP_USER))
        return error_response("403 Forbidden", "The bootstrap administrator cannot be changed here.");
    struct user *existing = find_user(store, username);
    if (!strcmp(action, "delete")) {
        if (!existing)
            return error_response("404 Not Found", "Unknown user.");
        size_t index = (size_t)(existing - store->users);
        store->user_count--;
        memmove(existing, existing + 1, (store->user_count - index) * sizeof(*existing));
        return mutation_response(save_accounts(store), false);
    }
    if (strcmp(action, "save"))
        return error_response("400 Bad Request", "Invalid user action.");

    const char *area_id = field(form, FIELD_AREA), *enabled = field(form, FIELD_ENABLED), *password = field(form, FIELD_PASSWORD);
    struct user user = {0};
    if (!parse_role(field(form, FIELD_ROLE), &user.role) || (strcmp(enabled, "0") && strcmp(enabled, "1")) ||
        (user.role == DSP_ROLE_ADMIN ? *area_id != '\0' : !identifier(area_id, false)) ||
        !area_allows_role(find_area(store, area_id), user.role) ||
        (!existing && !*password) || strnlen(password, PASSWORD_LIMIT + 1) > PASSWORD_LIMIT)
        return error_response("400 Bad Request", "Invalid role, area, account status or password.");
    if (!existing && store->user_count == USER_LIMIT + 1)
        return error_response("409 Conflict", "The account limit has been reached.");

    strcpy(user.username, username);
    strcpy(user.area, area_id);
    user.enabled = enabled[0] == '1';
    if (*password) {
        if (!make_password_hash(password, user.hash))
            return storage_error();
    } else {
        strcpy(user.hash, existing->hash);
    }
    // Persist the revocation and account update together. Stale sessions cannot survive a partial write.
    if (!existing || *password || user.enabled != existing->enabled || user.role != existing->role || strcmp(user.area, existing->area)) {
        if (!random_digest(user.revision))
            return storage_error();
    } else {
        strcpy(user.revision, existing->revision);
    }
    if (!existing)
        existing = &store->users[store->user_count++];
    *existing = user;
    return mutation_response(save_accounts(store), false);
}

static bool area_used_by_incompatible_role(const struct store *store, const char *id, const struct area *proposed)
{
    for (size_t i = 1; i < store->user_count; i++) {
        const struct user *user = &store->users[i];
        if (!strcmp(user->area, id) && !area_allows_role(proposed, user->role))
            return true;
    }
    return false;
}

static int update_area(struct store *store, const struct form *form)
{
    const char *id = field(form, FIELD_ID), *action = field(form, FIELD_ACTION);
    if (!identifier(id, false))
        return error_response("400 Bad Request", "Invalid area ID.");
    struct area *existing = find_area(store, id);
    if (!strcmp(action, "delete")) {
        if (!existing)
            return error_response("404 Not Found", "Unknown area.");
        if (area_used_by_incompatible_role(store, id, NULL))
            return error_response("409 Conflict", "Remove the area's account assignments first.");
        size_t index = (size_t)(existing - store->areas);
        store->area_count--;
        memmove(existing, existing + 1, (store->area_count - index) * sizeof(*existing));
        return mutation_response(save_accounts(store), false);
    }
    if (strcmp(action, "save"))
        return error_response("400 Bad Request", "Invalid area action.");
    struct area proposed = {0};
    if (!parse_area(&proposed, id, field(form, FIELD_NAME), field(form, FIELD_DEVICE), field(form, FIELD_CHANNELS),
                    field(form, FIELD_MIN_GAIN), field(form, FIELD_MAX_GAIN)) || !configured_device(proposed.device))
        return error_response("400 Bad Request", "Invalid area name, device, channels or gain bounds.");
    if (area_used_by_incompatible_role(store, id, &proposed))
        return error_response("409 Conflict", "The channels are incompatible with assigned account roles.");
    if (!existing && store->area_count == AREA_LIMIT)
        return error_response("409 Conflict", "The area limit has been reached.");
    if (!existing)
        existing = &store->areas[store->area_count++];
    *existing = proposed;
    return mutation_response(save_accounts(store), false);
}

enum endpoint { LOGIN, LOGOUT, SESSION, USERS, AREAS, UNKNOWN_ENDPOINT };

static enum endpoint account_endpoint(const char *path)
{
    static const char *const paths[] = {
        "/v1/account/login", "/v1/account/logout", "/v1/account/session", "/v1/account/users", "/v1/account/areas"
    };
    if (path) {
        for (size_t i = 0; i < sizeof(paths) / sizeof(*paths); i++) {
            if (!strcmp(path, paths[i]))
                return (enum endpoint)i;
        }
    }
    return UNKNOWN_ENDPOINT;
}

static int respond_account(struct store *store, enum endpoint endpoint, bool post, const struct form *form,
                           bool valid_form, const char *digest, intmax_t now)
{
    if (endpoint == LOGOUT) {
        if (!valid_form)
            return error_response("400 Bad Request", "Invalid account form.");
        return logout(store, digest);
    }
    struct principal principal = digest ? find_principal(store, digest, now) : (struct principal){0};
    if (!principal.user)
        return unauthorized();
    if (endpoint == SESSION)
        return session_response(principal, NULL);
    if (principal.user->role != DSP_ROLE_ADMIN)
        return error_response("403 Forbidden", "Administrator access is required.");
    if (!valid_form)
        return error_response("400 Bad Request", "Invalid account form.");
    if (endpoint == USERS)
        return post ? update_user(store, form) : list_users(store);
    return post ? update_area(store, form) : list_areas(store);
}

int run_account_cgi(const char *base, const char *runtime, const char *origin)
{
    enum endpoint endpoint = account_endpoint(getenv("PATH_INFO"));
    if (endpoint == UNKNOWN_ENDPOINT)
        return error_response("404 Not Found", "Unknown account path.");
    if (!origin || strncmp(origin, "https://", 8) || !origin[8])
        return error_response("403 Forbidden", "Sign in over HTTPS to use the account API.");
    const char *method = getenv("REQUEST_METHOD");
    bool post = method && !strcmp(method, "POST"), get = method && !strcmp(method, "GET");
    bool allow_post = endpoint != SESSION, allow_get = endpoint != LOGIN && endpoint != LOGOUT;
    if (!(post && allow_post) && !(get && allow_get))
        return method_not_allowed(allow_post, allow_get);
    if (post) {
        const char *request_origin = getenv("HTTP_ORIGIN");
        if (!request_origin || strcmp(request_origin, origin))
            return error_response("403 Forbidden", "Request origin not allowed.");
    }
    const char *query = getenv("QUERY_STRING");
    if (query && *query)
        return error_response("400 Bad Request", "The account API does not accept query parameters.");
    struct form form = {0};
    bool valid_form = !post || read_form(&form);
    char digest[SHA256_HEX_SIZE + 1];
    const char *session = cookie_digest(getenv("HTTP_COOKIE"), digest) ? digest : NULL;
    if (endpoint == LOGIN) {
        if (!valid_form)
            return error_response("400 Bad Request", "Invalid account form.");
        return sign_in(base, runtime, &form, session);
    }
    if (!session && endpoint != LOGOUT)
        return unauthorized();
    struct store store = {.base = -1, .runtime = -1, .lock = -1};
    int result = lock_store(&store, base, runtime, post) && load_accounts(&store) && load_sessions(&store) ?
        respond_account(&store, endpoint, post, &form, valid_form, session, session_time()) : storage_error();
    close_store(&store);
    return result;
}
