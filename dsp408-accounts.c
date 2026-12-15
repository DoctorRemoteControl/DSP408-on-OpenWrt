#define _POSIX_C_SOURCE 200809L

#include "dsp408-accounts.h"
#include "dsp408-mapping.h"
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
#define BOOTSTRAP_LOGIN "admin"

enum {
    USER_LIMIT = 32, AREA_LIMIT = 32, SESSION_LIMIT = 64, SESSIONS_PER_USER = 8,
    SESSION_SECONDS = 12 * 60 * 60, FORM_LIMIT = 2048, COOKIE_LIMIT = 4096,
    NAME_LIMIT = 80, PASSWORD_LIMIT = 256, HASH_LIMIT = 128, LINE_LIMIT = 384,
    FUNCTION_LIMIT = 128, USER_FORM_LIMIT = FORM_LIMIT + FUNCTION_LIMIT * LINE_LIMIT * 3,
    ACCOUNT_STORE_LIMIT = (USER_LIMIT * (1 + FUNCTION_LIMIT) + AREA_LIMIT) * LINE_LIMIT,
    BOOTSTRAP_FILE_LIMIT = 4096, LOGIN_WINDOW = 60, LOGIN_LIMIT = 8, LOGIN_ADDRESS_LIMIT = 64
};

static const char account_file[] = "accounts.tsv";
static const char surface_store_path[] = "surfaces.db";
static const char pending_accounts[] = ".permissions-accounts.next";
static const char pending_surfaces[] = ".permissions-surfaces.next";
static const char session_file[] = "sessions.tsv";
static const char attempts_file[] = "login-attempts.tsv";
static const char hash_alphabet[] = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
static const char *const role_names[] = { "admin", "tech", "volume", "read", "surface" };

struct function_grant {
    const struct mapping_field *field;
    char device[25], operation[25];
    unsigned channels, read_channels;
    double minimum, maximum;
};

struct function_list {
    size_t count;
    struct function_grant *rows;
};

struct user {
    char username[33], area[25], revision[SHA256_HEX_SIZE + 1], hash[HASH_LIMIT + 1];
    enum dsp_account_role role;
    bool enabled, manage_accounts;
    struct function_list functions;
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

static bool parse_db_bound(const char *value, double minimum, double maximum, double *result)
{
    char *end;
    if (!*value || strnlen(value, 32) == 32 || value[strspn(value, "0123456789+-.eE")])
        return false;
    errno = 0;
    double number = strtod(value, &end);
    if (errno || *end || !isfinite(number) || number < minimum || number > maximum)
        return false;
    *result = number;
    return true;
}

static bool parse_gain(const char *value, double *gain)
{
    return parse_db_bound(value, -60, 12, gain);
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

static bool role_uses_area(enum dsp_account_role role)
{
    return role != DSP_ROLE_ADMIN && role != DSP_ROLE_SURFACE;
}

static bool area_allows_role(const struct area *area, enum dsp_account_role role)
{
    if (!role_uses_area(role))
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
    for (size_t i = 0; i < store->user_count; i++)
        free(store->users[i].functions.rows);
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

/* The durable accounts rename commits both files. Finish installing grants
 * before making an enabled account visible, also after a process restart. */
static bool finish_permissions(int directory)
{
    if (renameat(directory, pending_surfaces, directory, surface_store_path) && errno != ENOENT)
        return false;
    return fsync(directory) == 0 && !renameat(directory, pending_accounts, directory, account_file) &&
           fsync(directory) == 0;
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
    if (result != 0)
        return false;
    if (fstatat(store->base, pending_accounts, &status, AT_SYMLINK_NOFOLLOW))
        return errno == ENOENT;
    if (!write) {
        if (flock(store->lock, LOCK_EX))
            return false;
        if (fstatat(store->base, pending_accounts, &status, AT_SYMLINK_NOFOLLOW))
            return errno == ENOENT;
    }
    return finish_permissions(store->base);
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

static size_t read_fields(char *line, char delimiter, char **fields, size_t capacity)
{
    for (size_t i = 0; i < capacity; i++) {
        fields[i] = line;
        char *end = strchr(line, delimiter);
        if (!end)
            return i + 1;
        *end = '\0';
        line = end + 1;
    }
    return 0;
}

static bool split_fields(char *line, char delimiter, char **fields, size_t count)
{
    return read_fields(line, delimiter, fields, count) == count;
}

static bool append_function(struct function_list *list, char **fields)
{
    struct function_grant grant = {0};
    if (list->count >= FUNCTION_LIMIT || !identifier(fields[0], false) ||
        strlen(fields[1]) >= sizeof(grant.operation) || !strcmp(fields[2], "*") ||
        !parse_channels(fields[2], &grant.channels))
        return false;
    strcpy(grant.device, fields[0]);
    strcpy(grant.operation, fields[1]);
    grant.read_channels = grant.channels;
    struct mapping_target target = {0};
    for (unsigned ch = 0; ch < CHANNEL_COUNT; ch++) {
        if (!(grant.channels & (1u << ch)))
            continue;
        if (!mapping_target(grant.operation, ch, &target))
            return false;
        if (target.field->mode == SET_ROUTE || target.field->mode == SET_MATRIX_GAIN)
            grant.read_channels |= 1u << target.selector;
    }
    if (!target.field || !parse_db_bound(fields[3], target.field->minimum, target.field->maximum, &grant.minimum) ||
        !parse_db_bound(fields[4], target.field->minimum, target.field->maximum, &grant.maximum) ||
        grant.minimum > grant.maximum)
        return false;
    grant.field = target.field;
    for (size_t i = 0; i < list->count; i++) {
        const struct function_grant *other = &list->rows[i];
        if ((other->channels & grant.channels) && !strcmp(other->device, grant.device) &&
            !strcmp(other->operation, grant.operation))
            return false;
    }
    struct function_grant *rows = realloc(list->rows, (list->count + 1) * sizeof(*rows));
    if (!rows)
        return false;
    list->rows = rows;
    list->rows[list->count++] = grant;
    return true;
}

static bool same_function(const struct function_grant *a, const struct function_grant *b)
{
    return a->channels == b->channels && a->minimum == b->minimum && a->maximum == b->maximum &&
        !strcmp(a->device, b->device) && !strcmp(a->operation, b->operation);
}

static bool assignable_function(const struct function_grant *grant, const struct function_list *previous)
{
    if (configured_device(grant->device))
        return true;
    /* A removed device can keep its existing assignments until it returns to the registry. */
    for (size_t i = 0; i < previous->count; i++)
        if (same_function(grant, &previous->rows[i]))
            return true;
    return false;
}

static bool read_function_form(struct function_list *list, char *rows, const struct function_list *previous)
{
    while (*rows) {
        char *fields[5], *next = strchr(rows, '\n');
        if (next)
            *next++ = '\0';
        if (!split_fields(rows, '|', fields, 5) || !append_function(list, fields) ||
            !assignable_function(&list->rows[list->count - 1], previous))
            return false;
        if (!next)
            break;
        rows = next;
    }
    return true;
}

static void format_channels(unsigned mask, char out[121])
{
    char *end = out;
    for (unsigned i = 0; i < CHANNEL_COUNT; i++) {
        if (mask & (1u << i)) {
            if (end != out)
                *end++ = ',';
            size_t length = strlen(channels[i]);
            memcpy(end, channels[i], length);
            end += length;
        }
    }
    *end = '\0';
}

static bool same_functions(const struct function_list *a, const struct function_list *b)
{
    if (a->count != b->count)
        return false;
    for (size_t i = 0; i < a->count; i++)
        if (!same_function(&a->rows[i], &b->rows[i]))
            return false;
    return true;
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
    char *fields[8];
    size_t count = read_fields(line, '\t', fields, 8);
    if (count != 7 && count != 8)
        return false;
    if (!strcmp(fields[0], "function")) {
        struct user *user = find_user(store, fields[1]);
        return count == 7 && user && user->role == DSP_ROLE_SURFACE && append_function(&user->functions, &fields[2]);
    }
    if (!strcmp(fields[0], "area")) {
        if (count != 7)
            return false;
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
        (role_uses_area(user->role) ? !identifier(fields[3], false) : *fields[3] != '\0') ||
        (strcmp(fields[4], "0") && strcmp(fields[4], "1")) || !valid_digest(fields[5]) || !valid_password_hash(fields[6]))
        return false;
    if (count == 8) {
        if (user->role != DSP_ROLE_SURFACE || (strcmp(fields[7], "0") && strcmp(fields[7], "1")))
            return false;
        user->manage_accounts = fields[7][0] == '1';
    }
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
    if (!load_bootstrap(store) || !open_read(store->base, account_file, ACCOUNT_STORE_LIMIT, true, &file))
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
        if (store->session_count == SESSION_LIMIT || !split_fields(line, '\t', fields, 4) ||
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

static bool save_accounts_to(const struct store *store, const char *path)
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
        fprintf(file, "user\t%s\t%s\t%s\t%d\t%s\t%s%s\n", user->username, role_names[user->role], user->area,
                user->enabled, user->revision, user->hash, user->manage_accounts ? "\t1" : "");
        for (size_t j = 0; j < user->functions.count; j++) {
            const struct function_grant *grant = &user->functions.rows[j];
            char selected[121];
            format_channels(grant->channels, selected);
            fprintf(file, "function\t%s\t%s\t%s\t%s\t%.17g\t%.17g\n",
                    user->username, grant->device, grant->operation, selected, grant->minimum, grant->maximum);
        }
    }
    return finish_update(store->base, file, temporary, path);
}

static bool save_accounts(const struct store *store)
{
    return save_accounts_to(store, account_file);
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
        if (++records > LOGIN_ADDRESS_LIMIT || !split_fields(line, '\t', fields, 3) || !valid_digest(fields[0]) ||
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

static void fill_account(struct dsp_account *account, const struct user *user, const struct area *area)
{
    *account = (struct dsp_account){.role = user->role};
    account->manage_accounts = user->manage_accounts;
    strcpy(account->username, user->username);
    if (area) {
        strcpy(account->area, area->id);
        strcpy(account->device, area->device);
        strcpy(account->channels, area->channels);
        account->min_gain = area->min_gain;
        account->max_gain = area->max_gain;
    }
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
    if (principal.user)
        fill_account(account, principal.user, principal.area);
    close_store(&store);
    return principal.user != NULL;
}

enum field {
    FIELD_ACTION, FIELD_USERNAME, FIELD_PASSWORD, FIELD_ROLE, FIELD_AREA, FIELD_ENABLED, FIELD_ID, FIELD_NAME,
    FIELD_DEVICE, FIELD_CHANNELS, FIELD_MIN_GAIN, FIELD_MAX_GAIN, FIELD_RECIPIENT_REVISION, FIELD_FUNCTIONS,
    FIELD_MANAGE_ACCOUNTS, FIELD_ASSIGNMENTS, FIELD_JSON, FIELD_POLICY, FIELD_WIDGETS, FIELD_REVISION, FIELD_PREVIOUS, FIELD_GRANTS,
    FIELD_SCOPE_REVISION, FIELD_COUNT
};

struct form {
    char *values[FIELD_COUNT];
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

static bool read_form(struct form *form, char *body, size_t limit, size_t first_field_limit, char **allocation)
{
    static const char *const fields[FIELD_COUNT] = {
        "action", "username", "password", "role", "area", "enabled", "id", "name", "device", "channels",
        "min_gain", "max_gain", "recipient_revision", "functions", "manage_accounts", "assignments", "json", "policy", "widgets",
        "revision", "previous", "grants", "scope_revision"
    };
    const char *length_text = getenv("CONTENT_LENGTH");
    if (!length_text || !strcmp(length_text, "0"))
        return true;
    size_t width = limit == FORM_LIMIT ? 5 : 8;
    if (!form_content_type(getenv("CONTENT_TYPE")) || !*length_text ||
        strnlen(length_text, width) == width || length_text[strspn(length_text, "0123456789")])
        return false;
    size_t length = strtoul(length_text, NULL, 10);
    if (length > limit)
        return false;
    if (!body)
        body = *allocation = malloc(length + 1);
    if (!body || fread(body, 1, length, stdin) != length || memchr(body, '\0', length))
        return false;
    body[length] = '\0';
    char *entry = body;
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
        if (field >= first_field_limit || form->values[field])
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

static void area_scope_text(const struct area *area, char text[256])
{
    snprintf(text, 256, "%s\t%s\t%s\t%.17g\t%.17g",
             area->id, area->device, area->channels, area->min_gain, area->max_gain);
}

static void area_scope_revision(const struct area *area, char revision[SHA256_HEX_SIZE + 1])
{
    char scope[256];
    area_scope_text(area, scope);
    sha256_hex((const uint8_t *)scope, strlen(scope), revision);
}

static void recipient_revision(const struct user *user, char revision[SHA256_HEX_SIZE + 1])
{
    char identity[128];
    snprintf(identity, sizeof(identity), "surface-recipient\t%s\t%s", user->username, user->revision);
    sha256_hex((const uint8_t *)identity, strlen(identity), revision);
}

static void print_recipient_revision(const struct user *user)
{
    if (user->role == DSP_ROLE_SURFACE) {
        char revision[SHA256_HEX_SIZE + 1];
        recipient_revision(user, revision);
        printf(",\"recipient_revision\":\"%s\"", revision);
    }
}

static void print_account_permissions(const struct user *user)
{
    if (user->role != DSP_ROLE_SURFACE)
        return;
    print_recipient_revision(user);
    printf(",\"manage_accounts\":%s,\"functions\":[", user->manage_accounts ? "true" : "false");
    for (size_t i = 0; i < user->functions.count; i++) {
        const struct function_grant *grant = &user->functions.rows[i];
        printf("%s{\"device\":\"%s\",\"operation\":\"%s\",\"channels\":[", i ? "," : "", grant->device, grant->operation);
        bool comma = false;
        for (unsigned ch = 0; ch < CHANNEL_COUNT; ch++) {
            if (grant->channels & (1u << ch)) {
                printf("%s\"%s\"", comma ? "," : "", channels[ch]);
                comma = true;
            }
        }
        printf("],\"min\":%.17g,\"max\":%.17g}", grant->minimum, grant->maximum);
    }
    fputc(']', stdout);
}

static int user_mutation_response(bool saved, const struct user *user)
{
    if (!saved || user->role != DSP_ROLE_SURFACE)
        return mutation_response(saved, false);
    response_headers("200 OK");
    fputs("\r\n{\"ok\":true", stdout);
    print_recipient_revision(user);
    puts("}");
    return 0;
}

static void print_area(const struct area *area, bool include_scope_revision)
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
    printf(",\"min_gain\":%.17g,\"max_gain\":%.17g", area->min_gain, area->max_gain);
    if (include_scope_revision) {
        char revision[SHA256_HEX_SIZE + 1];
        area_scope_revision(area, revision);
        printf(",\"scope_revision\":\"%s\"", revision);
    }
    fputc('}', stdout);
}

static int session_response(struct principal principal, const char *token)
{
    response_headers("200 OK");
    if (token)
        set_cookie(token, SESSION_SECONDS);
    fputs("\r\n{\"username\":", stdout);
    print_json_string(principal.user->username);
    printf(",\"role\":\"%s\",\"area\":", role_names[principal.user->role]);
    print_area(principal.area, false);
    print_account_permissions(principal.user);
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
        printf(",\"enabled\":%s,\"bootstrap\":%s", user->enabled ? "true" : "false", i ? "false" : "true");
        print_account_permissions(user);
        fputc('}', stdout);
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
        print_area(&store->areas[i], true);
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

static struct user *login_user(struct store *store, const char *username)
{
    struct user *user = find_user(store, username);
    /* An existing account owns its name even when it is disabled. */
    if (!user && !strcmp(username, BOOTSTRAP_LOGIN))
        return &store->users[0];
    return user;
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
            struct principal principal = current_principal(&store, login_user(&store, username));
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
        struct principal principal = current_principal(&store, login_user(&store, username));
        if (!principal.user || strcmp(snapshot.username, principal.user->username) ||
            !constant_equal(snapshot.revision, principal.user->revision, SHA256_HEX_SIZE))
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

enum {
    SURFACE_LIMIT = 16, WIDGET_LIMIT = 64, SURFACE_JSON_LIMIT = 64 * 1024, SURFACE_POLICY_LIMIT = 128 * 1024,
    WIDGET_LIST_LIMIT = WIDGET_LIMIT * 25, GRANT_LIMIT = USER_LIMIT * SURFACE_LIMIT,
    GRANT_CHANGES_LIMIT = USER_LIMIT * (32 + SHA256_HEX_SIZE + 4 + 2 * WIDGET_LIST_LIMIT),
    SURFACE_FORM_LIMIT = 3 * (SURFACE_JSON_LIMIT + SURFACE_POLICY_LIMIT + GRANT_CHANGES_LIMIT) + 512,
    GRANT_FORM_LIMIT = 6 * WIDGET_LIST_LIMIT + 512,
    SURFACE_STORE_LINE_LIMIT = WIDGET_LIST_LIMIT + 96,
    SURFACE_STORE_LIMIT = SURFACE_LIMIT * (SURFACE_JSON_LIMIT + SURFACE_POLICY_LIMIT + 150) +
                          GRANT_LIMIT * SURFACE_STORE_LINE_LIMIT
};

struct surface_widget {
    char id[25];
    bool writable;
};

struct published_surface {
    char id[25], area[25], nonce[SHA256_HEX_SIZE + 1];
    char required_device[25];
    char *json, *policy;
    struct surface_widget widgets[WIDGET_LIMIT];
    size_t widget_count;
};

struct surface_grant {
    char username[33], surface[25];
    char *widgets;
};

struct surface_store {
    struct published_surface surfaces[SURFACE_LIMIT];
    struct surface_grant grants[GRANT_LIMIT];
    size_t surface_count, grant_count;
};

static int widget_index(const struct published_surface *surface, const char *id)
{
    for (size_t i = 0; i < surface->widget_count; i++) {
        if (!strcmp(surface->widgets[i].id, id))
            return (int)i;
    }
    return -1;
}

static void json_whitespace(const char **json)
{
    *json += strspn(*json, " \t\r\n");
}

static bool json_take(const char **json, char byte)
{
    json_whitespace(json);
    if (**json != byte)
        return false;
    (*json)++;
    return true;
}

static bool json_hex(const char **json, unsigned *code)
{
    *code = 0;
    for (unsigned i = 0; i < 4; i++) {
        unsigned digit = hex_digit(**json);
        if (digit > 15)
            return false;
        (*json)++;
        *code = *code * 16 + digit;
    }
    return true;
}

static bool json_utf8(const char **json, unsigned start)
{
    unsigned next;
    if (start >= 0xc2 && start <= 0xdf)
        next = 1;
    else if (start >= 0xe0 && start <= 0xef)
        next = 2;
    else if (start >= 0xf0 && start <= 0xf4)
        next = 3;
    else
        return false;
    unsigned first = (unsigned char)**json;
    if ((start == 0xe0 && first < 0xa0) || (start == 0xed && first > 0x9f) ||
        (start == 0xf0 && first < 0x90) || (start == 0xf4 && first > 0x8f))
        return false;
    for (unsigned i = 0; i < next; i++) {
        if (((unsigned char)**json & 0xc0) != 0x80)
            return false;
        (*json)++;
    }
    return true;
}

/* Return ASCII token text for structural names, marking all other strings as non-tokens. */
static bool json_string(const char **json, char *token, size_t capacity)
{
    if (!json_take(json, '"'))
        return false;
    size_t length = 0;
    while (**json != '"') {
        unsigned code = (unsigned char)**json;
        if (code < 0x20)
            return false;
        (*json)++;
        if (code >= 0x80) {
            if (!json_utf8(json, code))
                return false;
        } else if (code == '\\') {
            char escape = **json;
            if (!escape || !strchr("\"\\/bfnrtu", escape))
                return false;
            (*json)++;
            if (escape == 'u') {
                if (!json_hex(json, &code) || (code >= 0xdc00 && code <= 0xdfff))
                    return false;
                if (code >= 0xd800 && code <= 0xdbff) {
                    unsigned low;
                    if (strncmp(*json, "\\u", 2))
                        return false;
                    *json += 2;
                    if (!json_hex(json, &low) || low < 0xdc00 || low > 0xdfff)
                        return false;
                }
            } else {
                code = escape == '"' || escape == '\\' || escape == '/' ? (unsigned)escape : 0;
            }
        }
        if (token && length + 1 < capacity)
            token[length] = code >= 0x20 && code < 0x7f ? (char)code : '\x7f';
        length++;
    }
    (*json)++;
    if (token)
        token[length < capacity ? length : 0] = '\0';
    return true;
}

static bool json_number(const char **json)
{
    const char *end = *json;
    if (*end == '-')
        end++;
    if (!ascii_digit(*end))
        return false;
    if (*end++ != '0')
        end += strspn(end, "0123456789");
    if (*end == '.') {
        end++;
        if (!ascii_digit(*end))
            return false;
        end += strspn(end, "0123456789");
    }
    if (*end == 'e' || *end == 'E') {
        end++;
        if (*end == '-' || *end == '+')
            end++;
        if (!ascii_digit(*end))
            return false;
        end += strspn(end, "0123456789");
    }
    *json = end;
    return true;
}

static bool json_value(const char **json, unsigned depth)
{
    json_whitespace(json);
    if (depth > 32)
        return false;
    char start = **json;
    if (start == '"')
        return json_string(json, NULL, 0);
    if (start == '{' || start == '[') {
        (*json)++;
        char close = start == '{' ? '}' : ']';
        if (json_take(json, close))
            return true;
        do {
            if ((start == '{' && (!json_string(json, NULL, 0) || !json_take(json, ':'))) ||
                !json_value(json, depth + 1))
                return false;
        } while (json_take(json, ','));
        return json_take(json, close);
    }
    const char *literal = start == 't' ? "true" : start == 'f' ? "false" : start == 'n' ? "null" : NULL;
    if (!literal)
        return json_number(json);
    size_t length = strlen(literal);
    if (strncmp(*json, literal, length))
        return false;
    *json += length;
    return true;
}

static bool json_widget(const char **json, struct published_surface *surface)
{
    if (surface->widget_count == WIDGET_LIMIT || !json_take(json, '{'))
        return false;
    struct surface_widget widget = {0};
    char type[10] = {0};
    do {
        char key[5];
        if (!json_string(json, key, sizeof(key)) || !json_take(json, ':'))
            return false;
        if (!strcmp(key, "id")) {
            if (widget.id[0] || !json_string(json, widget.id, sizeof(widget.id)) || !identifier(widget.id, false))
                return false;
        } else if (!strcmp(key, "type")) {
            if (type[0] || !json_string(json, type, sizeof(type)) || !type[0])
                return false;
        } else if (!json_value(json, 1)) {
            return false;
        }
    } while (json_take(json, ','));
    widget.writable = !strcmp(type, "fader") || !strcmp(type, "button");
    if (!json_take(json, '}') || !widget.id[0] || widget_index(surface, widget.id) >= 0 ||
        (!widget.writable && strcmp(type, "meter") && strcmp(type, "indicator") && strcmp(type, "value")))
        return false;
    surface->widgets[surface->widget_count++] = widget;
    return true;
}

static bool json_binding(const char **json, char required_device[25])
{
    if (!json_take(json, '{'))
        return false;
    char device[25] = {0};
    do {
        char key[9];
        if (!json_string(json, key, sizeof(key)) || !json_take(json, ':'))
            return false;
        if (!strcmp(key, "deviceId")) {
            if (device[0] || !json_string(json, device, sizeof(device)) ||
                (strcmp(device, "@selected") && !identifier(device, false)))
                return false;
        } else if (!json_value(json, 4)) {
            return false;
        }
    } while (json_take(json, ','));
    if (!json_take(json, '}') || !device[0])
        return false;
    if (strcmp(device, "@selected")) {
        if (required_device[0] && strcmp(required_device, device))
            return false;
        strcpy(required_device, device);
    }
    return true;
}

static bool json_profile(const char **json, char required_device[25])
{
    if (!json_take(json, '{'))
        return false;
    bool bindings = false;
    do {
        char key[9];
        if (!json_string(json, key, sizeof(key)) || !json_take(json, ':'))
            return false;
        if (!strcmp(key, "bindings")) {
            if (bindings || !json_take(json, '['))
                return false;
            if (!json_take(json, ']')) {
                do {
                    if (!json_binding(json, required_device))
                        return false;
                } while (json_take(json, ','));
                if (!json_take(json, ']'))
                    return false;
            }
            bindings = true;
        } else if (!json_value(json, 2)) {
            return false;
        }
    } while (json_take(json, ','));
    return bindings && json_take(json, '}');
}

static bool surface_json(const char *json, struct published_surface *surface)
{
    bool widgets = false, version = false, id = false, profile = false, scenes = false;
    if (!json_take(&json, '{'))
        return false;
    do {
        char key[8];
        if (!json_string(&json, key, sizeof(key)) || !json_take(&json, ':'))
            return false;
        json_whitespace(&json);
        if (!strcmp(key, "version")) {
            const char *start = json;
            if (version || !json_number(&json) || json - start != 1 || *start != '1')
                return false;
            version = true;
        } else if (!strcmp(key, "id")) {
            char document_id[25];
            if (id || !json_string(&json, document_id, sizeof(document_id)) || !identifier(document_id, false))
                return false;
            id = true;
        } else if (!strcmp(key, "widgets")) {
            if (widgets || !json_take(&json, '['))
                return false;
            if (!json_take(&json, ']')) {
                do {
                    if (!json_widget(&json, surface))
                        return false;
                } while (json_take(&json, ','));
                if (!json_take(&json, ']'))
                    return false;
            }
            widgets = true;
        } else if (!strcmp(key, "profile")) {
            if (profile || !json_profile(&json, surface->required_device))
                return false;
            profile = true;
        } else if (!strcmp(key, "scenes")) {
            if (scenes || *json != '[' || !json_value(&json, 1))
                return false;
            scenes = true;
        } else if (!json_value(&json, 1)) {
            return false;
        }
    } while (json_take(&json, ','));
    if (!json_take(&json, '}'))
        return false;
    json_whitespace(&json);
    return !*json && widgets && version && id && profile && scenes;
}

static bool surface_matches_area(const struct published_surface *surface, const struct area *area)
{
    return area && configured_device(area->device) &&
        (!surface->required_device[0] || !strcmp(surface->required_device, area->device));
}

struct policy_request {
    const char *widget, *operation, *channel;
    double value;
    bool allowed;
};

static bool surface_policy(const struct published_surface *surface, const struct area *area, struct policy_request *request)
{
    uint16_t seen[WIDGET_LIMIT][MAPPING_TARGET_LIMIT] = {{0}};
    if (!surface->policy)
        return false;
    for (const char *entry = surface->policy; *entry;) {
        char row[128], *fields[5];
        size_t length = strcspn(entry, "\n");
        if (!length || length >= sizeof(row))
            return false;
        memcpy(row, entry, length);
        row[length] = '\0';
        entry += length + (entry[length] == '\n');
        fields[0] = row;
        for (size_t i = 1; i < sizeof(fields) / sizeof(*fields); i++) {
            char *comma = strchr(fields[i - 1], ',');
            if (!comma)
                return false;
            *comma = '\0';
            fields[i] = comma + 1;
        }
        int widget = widget_index(surface, fields[0]);
        struct mapping_target target;
        unsigned channel = 0;
        while (channel < CHANNEL_COUNT && strcmp(channels[channel], fields[2]))
            channel++;
        double minimum, maximum;
        if (widget < 0 || !surface->widgets[widget].writable || !mapping_target(fields[1], channel, &target))
            return false;
        unsigned required = 1u << channel;
        if (target.field->mode == SET_ROUTE || target.field->mode == SET_MATRIX_GAIN)
            required |= 1u << target.selector;
        bool in_area = !area || (area->channel_mask & required) == required;
        if ((!request && !in_area) || (seen[widget][target.index] & (1u << channel)) ||
            !parse_db_bound(fields[3], target.field->minimum, target.field->maximum, &minimum) ||
            !parse_db_bound(fields[4], target.field->minimum, target.field->maximum, &maximum) || minimum > maximum)
            return false;
        seen[widget][target.index] |= 1u << channel;
        if (request && in_area && !strcmp(request->widget, fields[0]) && !strcmp(request->operation, fields[1]) &&
            !strcmp(request->channel, fields[2]) && request->value >= minimum && request->value <= maximum)
            request->allowed = true;
    }
    return true;
}

static struct published_surface *find_surface(struct surface_store *store, const char *id)
{
    for (size_t i = 0; i < store->surface_count; i++) {
        if (!strcmp(store->surfaces[i].id, id))
            return &store->surfaces[i];
    }
    return NULL;
}

static struct surface_grant *find_grant(struct surface_store *store, const char *username, const char *surface)
{
    for (size_t i = 0; i < store->grant_count; i++) {
        struct surface_grant *grant = &store->grants[i];
        if (!strcmp(grant->username, username) && !strcmp(grant->surface, surface))
            return grant;
    }
    return NULL;
}

static void clear_surface(struct published_surface *surface)
{
    free(surface->json);
    free(surface->policy);
}

static void free_surface_store(struct surface_store *store)
{
    if (!store)
        return;
    for (size_t i = 0; i < store->surface_count; i++)
        clear_surface(&store->surfaces[i]);
    for (size_t i = 0; i < store->grant_count; i++)
        free(store->grants[i].widgets);
    free(store);
}

static bool widget_list(const struct published_surface *surface, const char *csv, uint64_t *mask)
{
    if (strnlen(csv, WIDGET_LIST_LIMIT + 1) > WIDGET_LIST_LIMIT)
        return false;
    uint64_t seen = 0;
    size_t count = 0;
    for (const char *entry = csv; ; ) {
        size_t length = strcspn(entry, ",");
        char id[25];
        if (!length || length >= sizeof(id) || ++count > WIDGET_LIMIT)
            return false;
        memcpy(id, entry, length);
        id[length] = '\0';
        if (!identifier(id, false))
            return false;
        if (surface->json) {
            int widget = widget_index(surface, id);
            if (widget < 0 || (seen & (UINT64_C(1) << widget)))
                return false;
            seen |= UINT64_C(1) << widget;
        }
        if (!entry[length]) {
            if (mask)
                *mask = seen;
            return true;
        }
        entry += length + 1;
    }
}

static bool read_surface_part(FILE *file, const char *size, size_t limit, char **part, bool skip)
{
    if (!*size || strnlen(size, 8) == 8 || size[strspn(size, "0123456789")])
        return false;
    size_t length = strtoul(size, NULL, 10);
    if (length > limit)
        return false;
    if (skip)
        return fseek(file, (long)length, SEEK_CUR) == 0;
    *part = malloc(length + 1);
    if (!*part || fread(*part, 1, length, file) != length || memchr(*part, '\0', length))
        return false;
    (*part)[length] = '\0';
    return true;
}

static bool read_surface_entry(struct surface_store *store, FILE *file, char *line, const char *only)
{
    char *fields[5];
    if (store->surface_count == SURFACE_LIMIT || !split_fields(line, '\t', fields, 5) ||
        !identifier(fields[0], false) || !identifier(fields[1], false) || !valid_digest(fields[2]) ||
        find_surface(store, fields[0]))
        return false;
    struct published_surface *surface = &store->surfaces[store->surface_count++];
    strcpy(surface->id, fields[0]);
    strcpy(surface->area, fields[1]);
    strcpy(surface->nonce, fields[2]);
    bool skip = only && strcmp(only, surface->id);
    return read_surface_part(file, fields[3], SURFACE_JSON_LIMIT, &surface->json, skip) &&
        read_surface_part(file, fields[4], SURFACE_POLICY_LIMIT, &surface->policy, skip) && fgetc(file) == '\n' &&
        (skip || (surface_json(surface->json, surface) && surface_policy(surface, NULL, NULL)));
}

static bool read_grant_entry(struct surface_store *store, char *line)
{
    char *fields[3];
    if (store->grant_count == GRANT_LIMIT || !split_fields(line, '\t', fields, 3) ||
        !identifier(fields[0], true) || !identifier(fields[1], false) || find_grant(store, fields[0], fields[1]))
        return false;
    struct published_surface *surface = find_surface(store, fields[1]);
    if (!surface || !widget_list(surface, fields[2], NULL))
        return false;
    struct surface_grant *grant = &store->grants[store->grant_count++];
    strcpy(grant->username, fields[0]);
    strcpy(grant->surface, fields[1]);
    grant->widgets = strdup(fields[2]);
    return grant->widgets != NULL;
}

/* The registry stores length-framed UTF-8 JSON and policy text followed by grant rows. */
static struct surface_store *load_surface_store(int directory, const char *only)
{
    FILE *file;
    if (!open_read(directory, surface_store_path, SURFACE_STORE_LIMIT, true, &file))
        return NULL;
    struct surface_store *store = calloc(1, sizeof(*store));
    if (!file)
        return store;
    bool ok = store != NULL;
    char line[SURFACE_STORE_LINE_LIMIT];
    while (ok && fgets(line, sizeof(line), file)) {
        char *end = strchr(line, '\n');
        if (!end) {
            ok = false;
            break;
        }
        *end = '\0';
        if (!strncmp(line, "surface\t", 8))
            ok = read_surface_entry(store, file, line + 8, only);
        else if (!strncmp(line, "grant\t", 6))
            ok = read_grant_entry(store, line + 6);
        else
            ok = false;
    }
    ok = ok && !ferror(file);
    fclose(file);
    if (!ok) {
        free_surface_store(store);
        return NULL;
    }
    return store;
}

static bool save_surfaces_to(int directory, const struct surface_store *store, const char *path)
{
    const char temporary[] = ".surfaces.tmp";
    FILE *file = open_update(directory, temporary);
    if (!file)
        return false;
    for (size_t i = 0; i < store->surface_count; i++) {
        const struct published_surface *surface = &store->surfaces[i];
        fprintf(file, "surface\t%s\t%s\t%s\t%zu\t%zu\n%s%s\n", surface->id, surface->area, surface->nonce,
                strlen(surface->json), strlen(surface->policy), surface->json, surface->policy);
    }
    for (size_t i = 0; i < store->grant_count; i++) {
        const struct surface_grant *grant = &store->grants[i];
        fprintf(file, "grant\t%s\t%s\t%s\n", grant->username, grant->surface, grant->widgets);
    }
    return finish_update(directory, file, temporary, path);
}

static bool save_surface_store(int directory, const struct surface_store *store)
{
    return save_surfaces_to(directory, store, surface_store_path);
}

static void remove_grant(struct surface_store *store, struct surface_grant *grant)
{
    size_t index = (size_t)(grant - store->grants);
    free(grant->widgets);
    store->grant_count--;
    memmove(grant, grant + 1, (store->grant_count - index) * sizeof(*grant));
}

static bool save_permissions(struct store *accounts, const struct surface_store *surfaces)
{
    int directory = accounts->base;
    if (!save_surfaces_to(directory, surfaces, pending_surfaces))
        return false;
    if (!save_accounts_to(accounts, pending_accounts)) {
        struct stat status;
        if (fstatat(directory, pending_accounts, &status, AT_SYMLINK_NOFOLLOW) && errno == ENOENT)
            unlinkat(directory, pending_surfaces, 0);
        return false;
    }
    return finish_permissions(directory);
}

static bool save_revocation(struct store *accounts, const char *username)
{
    struct surface_store *store = load_surface_store(accounts->base, NULL);
    if (!store)
        return false;
    size_t previous = store->grant_count;
    for (size_t i = store->grant_count; i > 0; i--) {
        if (!strcmp(store->grants[i - 1].username, username))
            remove_grant(store, &store->grants[i - 1]);
    }
    bool ok = previous == store->grant_count ? save_accounts(accounts) : save_permissions(accounts, store);
    free_surface_store(store);
    return ok;
}

static void prune_surface_grants(struct surface_store *store, const struct published_surface *surface, bool deleted)
{
    for (size_t i = store->grant_count; i > 0; i--) {
        struct surface_grant *grant = &store->grants[i - 1];
        if (strcmp(grant->surface, surface->id))
            continue;
        char *out = grant->widgets;
        char *entry = grant->widgets;
        while (!deleted && *entry) {
            size_t length = strcspn(entry, ",");
            char next = entry[length];
            entry[length] = '\0';
            if (widget_index(surface, entry) >= 0) {
                if (out != grant->widgets)
                    *out++ = ',';
                memmove(out, entry, length);
                out += length;
            }
            if (!next)
                break;
            entry += length + 1;
        }
        *out = '\0';
        if (out == grant->widgets)
            remove_grant(store, grant);
    }
}

static void surface_revision(const struct published_surface *surface, const struct area *area,
                             char revision[SHA256_HEX_SIZE + 1])
{
    char json[SHA256_HEX_SIZE + 1], policy[SHA256_HEX_SIZE + 1], area_text[256], scope[512];
    sha256_hex((const uint8_t *)surface->json, strlen(surface->json), json);
    sha256_hex((const uint8_t *)surface->policy, strlen(surface->policy), policy);
    area_scope_text(area, area_text);
    snprintf(scope, sizeof(scope), "%s\t%s\t%s\t%s", surface->nonce, json, policy, area_text);
    sha256_hex((const uint8_t *)scope, strlen(scope), revision);
}

static bool function_index(const char *id, size_t *index)
{
    const char prefix[] = "@function-";
    if (strncmp(id, prefix, sizeof(prefix) - 1))
        return false;
    const char *number = id + sizeof(prefix) - 1;
    if (!*number || (*number == '0' && number[1]))
        return false;
    size_t value = 0;
    for (; *number; number++) {
        if (!ascii_digit(*number))
            return false;
        value = value * 10 + (unsigned)(*number - '0');
        if (value >= FUNCTION_LIMIT)
            return false;
    }
    *index = value;
    return true;
}

static bool direct_function_scope(const struct user *user, size_t index, const char *revision,
                                  struct dsp_account *account, const struct policy_request *request)
{
    if (!user || user->role != DSP_ROLE_SURFACE || index >= user->functions.count)
        return false;
    const struct function_grant *grant = &user->functions.rows[index];
    char current[SHA256_HEX_SIZE + 1];
    recipient_revision(user, current);
    if (!configured_device(grant->device) || !constant_equal(current, revision, SHA256_HEX_SIZE))
        return false;
    if (request) {
        if (strcmp(grant->operation, request->operation) || request->value < grant->minimum ||
            request->value > grant->maximum)
            return false;
        for (unsigned ch = 0; ch < CHANNEL_COUNT; ch++)
            if ((grant->channels & (1u << ch)) && !strcmp(request->channel, channels[ch]))
                return !strcasecmp(request->widget, channels[ch]);
        return false;
    }
    if (account) {
        fill_account(account, user, NULL);
        account->function = grant->field;
        strcpy(account->device, grant->device);
        format_channels(grant->read_channels, account->channels);
        account->min_gain = grant->minimum;
        account->max_gain = grant->maximum;
    }
    return true;
}

static bool resolve_surface(const char *base, const char *runtime, const char *cookie, const char *id,
                            const char *revision, struct dsp_account *account, struct policy_request *request)
{
    char digest[SHA256_HEX_SIZE + 1];
    size_t index = 0;
    bool direct = id && function_index(id, &index);
    if (!id || (!direct && !identifier(id, false)) || !revision || strnlen(revision, SHA256_HEX_SIZE + 1) != SHA256_HEX_SIZE ||
        !valid_digest(revision) || !cookie_digest(cookie, digest))
        return false;
    struct store accounts = {.base = -1, .runtime = -1, .lock = -1};
    struct principal principal = {0};
    if (lock_store(&accounts, base, runtime, false) && load_accounts(&accounts) && load_sessions(&accounts))
        principal = find_principal(&accounts, digest, session_time());
    if (direct) {
        bool allowed = direct_function_scope(principal.user, index, revision, account, request);
        close_store(&accounts);
        return allowed;
    }
    struct surface_store *store = principal.user && principal.user->role == DSP_ROLE_SURFACE ?
        load_surface_store(accounts.base, id) : NULL;
    const struct published_surface *surface = store ? find_surface(store, id) : NULL;
    const struct area *area = surface ? find_area(&accounts, surface->area) : NULL;
    const struct surface_grant *grant = surface ? find_grant(store, principal.user->username, id) : NULL;
    bool allowed = false;
    if (grant && surface_matches_area(surface, area)) {
        char current[SHA256_HEX_SIZE + 1];
        surface_revision(surface, area, current);
        allowed = constant_equal(current, revision, SHA256_HEX_SIZE);
        if (allowed && request) {
            bool gain = !strcmp(request->operation, "gain");
            allowed = csv_contains(grant->widgets, request->widget) &&
                (!strcmp(area->channels, "*") || csv_contains(area->channels, request->channel)) &&
                (!gain || (request->value >= area->min_gain && request->value <= area->max_gain)) &&
                surface_policy(surface, area, request) && request->allowed;
        }
        if (allowed && account)
            fill_account(account, principal.user, area);
    }
    free_surface_store(store);
    close_store(&accounts);
    return allowed;
}

bool dsp_surface_scope(const char *base, const char *runtime, const char *cookie,
                       const char *surface, const char *revision, struct dsp_account *account)
{
    return resolve_surface(base, runtime, cookie, surface, revision, account, NULL);
}

bool dsp_surface_write_allowed(const char *base, const char *runtime, const char *cookie,
                               const char *surface, const char *revision, const char *widget,
                               const char *operation, const char *channel, double value)
{
    if (!widget || !identifier(widget, false) || !operation || !channel || !isfinite(value))
        return false;
    struct policy_request request = {widget, operation, channel, value, false};
    return resolve_surface(base, runtime, cookie, surface, revision, NULL, &request);
}

static void print_widgets(const struct published_surface *surface, const char *allowed)
{
    bool comma = false;
    fputc('[', stdout);
    for (size_t i = 0; i < surface->widget_count; i++) {
        const char *id = surface->widgets[i].id;
        if (allowed && !csv_contains(allowed, id))
            continue;
        if (comma)
            fputc(',', stdout);
        print_json_string(id);
        comma = true;
    }
    fputc(']', stdout);
}

static void print_surface_json(const char *json)
{
    /* In parsed JSON these characters only occur inside strings. */
    for (; *json; json++) {
        switch (*json) {
        case '<': fputs("\\u003c", stdout); break;
        case '>': fputs("\\u003e", stdout); break;
        case '&': fputs("\\u0026", stdout); break;
        default: fputc(*json, stdout); break;
        }
    }
}

static int list_surfaces(struct store *accounts, struct surface_store *store, const struct user *user, bool catalog)
{
    response_headers("200 OK");
    fputs("\r\n{\"surfaces\":[", stdout);
    bool comma = false;
    for (size_t i = 0; i < store->surface_count; i++) {
        const struct published_surface *surface = &store->surfaces[i];
        const struct area *area = find_area(accounts, surface->area);
        const struct surface_grant *grant = find_grant(store, user->username, surface->id);
        if (!area || (!catalog && (!grant || !surface_matches_area(surface, area))))
            continue;
        char revision[SHA256_HEX_SIZE + 1];
        surface_revision(surface, area, revision);
        printf("%s{\"id\":\"%s\",\"area\":\"%s\",\"device\":\"%s\",\"revision\":\"%s\",\"channels\":\"%s\","
               "\"min_gain\":%.17g,\"max_gain\":%.17g,\"widgets\":", comma ? "," : "", surface->id, area->id,
               area->device, revision, area->channels, area->min_gain, area->max_gain);
        print_widgets(surface, catalog ? NULL : grant->widgets);
        fputs(",\"surface\":", stdout);
        print_surface_json(surface->json);
        fputc('}', stdout);
        comma = true;
    }
    puts("]}");
    return 0;
}

static int list_grants(struct store *accounts, struct surface_store *store)
{
    response_headers("200 OK");
    fputs("\r\n{\"grants\":[", stdout);
    bool comma = false;
    for (size_t i = 0; i < store->grant_count; i++) {
        const struct surface_grant *grant = &store->grants[i];
        const struct published_surface *surface = find_surface(store, grant->surface);
        const struct user *user = find_user(accounts, grant->username);
        if (!surface || !user || user->role != DSP_ROLE_SURFACE)
            continue;
        printf("%s{\"username\":\"%s\",\"surface\":\"%s\",\"widgets\":", comma ? "," : "", grant->username,
               grant->surface);
        print_widgets(surface, grant->widgets);
        fputc('}', stdout);
        comma = true;
    }
    puts("]}");
    return 0;
}

static bool revision_matches(struct store *accounts, const struct published_surface *surface, const char *expected)
{
    if (!surface)
        return !strcmp(expected, "new");
    const struct area *area = find_area(accounts, surface->area);
    if (!area)
        return false;
    char current[SHA256_HEX_SIZE + 1];
    surface_revision(surface, area, current);
    return !strcmp(current, expected);
}

enum grant_result { GRANT_OK, GRANT_INVALID, GRANT_STALE, GRANT_FULL, GRANT_STORAGE_ERROR,
                    GRANT_INVALID_RECIPIENT_REVISION, GRANT_STALE_RECIPIENT };

static int grant_error(enum grant_result result)
{
    if (result == GRANT_INVALID)
        return error_response("400 Bad Request", "Invalid surface grant changes.");
    if (result == GRANT_STALE)
        return error_response("409 Conflict", "The surface grant has changed. Reload and try again.");
    if (result == GRANT_FULL)
        return error_response("409 Conflict", "The surface grant limit has been reached.");
    if (result == GRANT_INVALID_RECIPIENT_REVISION)
        return error_response("400 Bad Request", "Provide a valid recipient revision.");
    if (result == GRANT_STALE_RECIPIENT)
        return error_response("409 Conflict", "The selected account has changed. Reload and try again.");
    return storage_error();
}

static enum grant_result compare_recipient(const struct user *user, const char *expected)
{
    if (!valid_digest(expected))
        return GRANT_INVALID_RECIPIENT_REVISION;
    if (!user || user->role != DSP_ROLE_SURFACE)
        return GRANT_STALE_RECIPIENT;
    char revision[SHA256_HEX_SIZE + 1];
    recipient_revision(user, revision);
    return !strcmp(expected, revision) ? GRANT_OK : GRANT_STALE_RECIPIENT;
}

static enum grant_result compare_grant(const struct published_surface *surface, const struct surface_grant *grant,
                                       const char *previous)
{
    if (!*previous)
        return grant ? GRANT_STALE : GRANT_OK;
    uint64_t expected, current;
    if (!surface || !widget_list(surface, previous, &expected))
        return GRANT_INVALID;
    if (!grant)
        return GRANT_STALE;
    if (!widget_list(surface, grant->widgets, &current))
        return GRANT_STORAGE_ERROR;
    return expected == current ? GRANT_OK : GRANT_STALE;
}

static enum grant_result set_grant(struct surface_store *store, const char *id, const char *username, const char *widgets)
{
    struct surface_grant *grant = find_grant(store, username, id);
    if (!*widgets) {
        if (grant)
            remove_grant(store, grant);
        return GRANT_OK;
    }
    if (!grant && store->grant_count == GRANT_LIMIT)
        return GRANT_FULL;
    char *saved_widgets = strdup(widgets);
    if (!saved_widgets)
        return GRANT_STORAGE_ERROR;
    if (grant) {
        free(grant->widgets);
    } else {
        grant = &store->grants[store->grant_count++];
        strcpy(grant->username, username);
        strcpy(grant->surface, id);
    }
    grant->widgets = saved_widgets;
    return GRANT_OK;
}

/* Compare against the original publication before the caller prunes removed widgets. */
static enum grant_result read_grant_changes(struct store *accounts, struct surface_store *store, char *rows,
                                            const struct published_surface *original,
                                            const struct published_surface *proposed, const char **changes)
{
    if (strnlen(rows, GRANT_CHANGES_LIMIT + 1) > GRANT_CHANGES_LIMIT)
        return GRANT_INVALID;
    while (*rows) {
        char *fields[4], *next = strchr(rows, '\n');
        if (next)
            *next++ = '\0';
        if (!split_fields(rows, ':', fields, 4) || !identifier(fields[0], true))
            return GRANT_INVALID;
        const struct user *user = find_user(accounts, fields[0]);
        enum grant_result result = compare_recipient(user, fields[1]);
        if (result != GRANT_OK)
            return result;
        size_t index = (size_t)(user - accounts->users);
        if (changes[index] || (*fields[3] && !widget_list(proposed, fields[3], NULL)))
            return GRANT_INVALID;
        const struct surface_grant *grant = find_grant(store, user->username, proposed->id);
        result = compare_grant(original, grant, fields[2]);
        if (result != GRANT_OK)
            return result;
        changes[index] = fields[3];
        if (!next)
            break;
        rows = next;
    }
    return GRANT_OK;
}

static int update_surface(struct store *accounts, struct surface_store *store, const struct form *form)
{
    const char *id = field(form, FIELD_ID), *action = field(form, FIELD_ACTION);
    if (!identifier(id, false))
        return error_response("400 Bad Request", "Invalid surface ID.");
    struct published_surface *existing = find_surface(store, id);
    if (!strcmp(action, "delete")) {
        if (!existing)
            return error_response("404 Not Found", "Unknown surface.");
        prune_surface_grants(store, existing, true);
        clear_surface(existing);
        size_t index = (size_t)(existing - store->surfaces);
        store->surface_count--;
        memmove(existing, existing + 1, (store->surface_count - index) * sizeof(*existing));
        return mutation_response(save_surface_store(accounts->base, store), false);
    }
    bool sharing = !strcmp(action, "share");
    if (!sharing && strcmp(action, "save"))
        return error_response("400 Bad Request", "Invalid surface action.");
    const struct area *area = find_area(accounts, field(form, FIELD_AREA));
    if (sharing) {
        const char *revision = field(form, FIELD_REVISION);
        if (strcmp(revision, "new") && !valid_digest(revision))
            return error_response("400 Bad Request", "Provide a valid surface revision.");
        if (!form->values[FIELD_GRANTS])
            return error_response("400 Bad Request", "Provide the surface grant changes.");
        if (!revision_matches(accounts, existing, revision))
            return error_response("409 Conflict", "The published surface has changed. Reload and try again.");
        const char *expected_scope = field(form, FIELD_SCOPE_REVISION);
        if (!valid_digest(expected_scope))
            return error_response("400 Bad Request", "Provide a valid area revision.");
        char scope[SHA256_HEX_SIZE + 1];
        if (area)
            area_scope_revision(area, scope);
        if (!area || strcmp(scope, expected_scope))
            return error_response("409 Conflict", "The selected area has changed. Reload and try again.");
    }
    if (!area || !configured_device(area->device))
        return error_response("400 Bad Request", "Select a configured area.");
    const char *json = field(form, FIELD_JSON), *policy = field(form, FIELD_POLICY);
    if (strnlen(json, SURFACE_JSON_LIMIT + 1) > SURFACE_JSON_LIMIT ||
        strnlen(policy, SURFACE_POLICY_LIMIT + 1) > SURFACE_POLICY_LIMIT)
        return error_response("400 Bad Request", "The surface or widget policy exceeds its size limit.");
    if (!existing && store->surface_count == SURFACE_LIMIT)
        return error_response("409 Conflict", "The published surface limit has been reached.");
    struct published_surface surface = {.json = strdup(json), .policy = strdup(policy)};
    strcpy(surface.id, id);
    strcpy(surface.area, area->id);
    bool grant_only = sharing && existing && !strcmp(existing->area, area->id) &&
        !strcmp(existing->json, json) && !strcmp(existing->policy, policy);
    if (grant_only)
        strcpy(surface.nonce, existing->nonce);
    if (!surface.json || !surface.policy || (!grant_only && !random_digest(surface.nonce))) {
        clear_surface(&surface);
        return storage_error();
    }
    const char *invalid = NULL;
    if (!surface_json(surface.json, &surface) || !surface_policy(&surface, area, NULL))
        invalid = "Invalid surface JSON, widget policy or area channels.";
    else if (!surface_matches_area(&surface, area))
        invalid = "The surface is bound to another DSP.";
    if (invalid) {
        clear_surface(&surface);
        return error_response("400 Bad Request", invalid);
    }
    const char *changes[USER_LIMIT + 1] = {0};
    if (sharing) {
        enum grant_result result = read_grant_changes(accounts, store, form->values[FIELD_GRANTS], existing,
                                                      &surface, changes);
        if (result != GRANT_OK) {
            clear_surface(&surface);
            return grant_error(result);
        }
    }
    if (existing) {
        prune_surface_grants(store, &surface, false);
        clear_surface(existing);
    } else {
        existing = &store->surfaces[store->surface_count++];
    }
    *existing = surface;
    for (size_t i = 0; i < accounts->user_count; i++) {
        if (changes[i]) {
            enum grant_result result = set_grant(store, id, accounts->users[i].username, changes[i]);
            if (result != GRANT_OK)
                return grant_error(result);
        }
    }
    return mutation_response(save_surface_store(accounts->base, store), false);
}

static bool manageable_recipient(const struct user *user)
{
    return user && user->role == DSP_ROLE_SURFACE && !user->manage_accounts;
}

static int update_grant(struct store *accounts, struct surface_store *store, const struct form *form,
                        const struct user *actor)
{
    const char *id = field(form, FIELD_ID), *username = field(form, FIELD_USERNAME), *action = field(form, FIELD_ACTION);
    if (!identifier(id, false) || !identifier(username, true))
        return error_response("400 Bad Request", "Invalid surface ID or username.");
    const struct user *user = find_user(accounts, username);
    if (actor->role != DSP_ROLE_ADMIN && !manageable_recipient(user))
        return error_response("403 Forbidden", "Only administrators can change privileged accounts.");
    if (form->values[FIELD_RECIPIENT_REVISION]) {
        enum grant_result result = compare_recipient(user, field(form, FIELD_RECIPIENT_REVISION));
        if (result != GRANT_OK)
            return grant_error(result);
    }
    const struct published_surface *surface = find_surface(store, id);
    if (form->values[FIELD_REVISION]) {
        const char *revision = field(form, FIELD_REVISION);
        if (!valid_digest(revision))
            return error_response("400 Bad Request", "Provide a valid surface revision.");
        if (!revision_matches(accounts, surface, revision))
            return error_response("409 Conflict", "The published surface has changed. Reload and try again.");
    }
    struct surface_grant *grant = find_grant(store, username, id);
    if (form->values[FIELD_PREVIOUS]) {
        enum grant_result result = compare_grant(surface, grant, field(form, FIELD_PREVIOUS));
        if (result != GRANT_OK)
            return grant_error(result);
    }
    if (!strcmp(action, "delete")) {
        if (!grant)
            return error_response("404 Not Found", "Unknown surface grant.");
        remove_grant(store, grant);
        return mutation_response(save_surface_store(accounts->base, store), false);
    }
    if (strcmp(action, "save"))
        return error_response("400 Bad Request", "Invalid grant action.");
    const char *widgets = field(form, FIELD_WIDGETS);
    if (!user || user->role != DSP_ROLE_SURFACE || !surface || !widget_list(surface, widgets, NULL))
        return error_response("400 Bad Request", "Select a surface account and valid widget IDs.");
    enum grant_result result = set_grant(store, id, username, widgets);
    if (result != GRANT_OK)
        return grant_error(result);
    return mutation_response(save_surface_store(accounts->base, store), false);
}

/* Each row compares the reviewed publication and widget selection. Local
 * drafts append an area revision and escaped JSON and policy fields. */
static int save_assignments(struct store *accounts, struct surface_store *store, const struct user *user,
                            bool publish, char *rows)
{
    bool seen[SURFACE_LIMIT] = {0};
    while (*rows) {
        char *fields[8], *next = strchr(rows, '\n');
        if (next)
            *next++ = '\0';
        size_t count = read_fields(rows, ':', fields, 8);
        if ((count != 4 && count != 8) || !identifier(fields[0], false) ||
            (count == 4 ? !valid_digest(fields[1]) : strcmp(fields[1], "new") != 0))
            return grant_error(GRANT_INVALID);
        struct published_surface *surface = find_surface(store, fields[0]);
        if (!revision_matches(accounts, surface, fields[1]))
            return error_response("409 Conflict", "The published surface has changed. Reload and try again.");
        if (!surface) {
            if (!publish)
                return error_response("403 Forbidden", "Only administrators can publish control surfaces.");
            const struct area *area = find_area(accounts, fields[4]);
            char scope[SHA256_HEX_SIZE + 1];
            if (area)
                area_scope_revision(area, scope);
            if (!area || strcmp(scope, fields[5]) || !configured_device(area->device))
                return error_response("409 Conflict", "The selected area has changed. Reload and try again.");
            if (store->surface_count == SURFACE_LIMIT)
                return error_response("409 Conflict", "The published surface limit has been reached.");
            if (*fields[2] || !*fields[3] || !decode_field(fields[6]) || !decode_field(fields[7]) ||
                strlen(fields[6]) > SURFACE_JSON_LIMIT || strlen(fields[7]) > SURFACE_POLICY_LIMIT)
                return grant_error(GRANT_INVALID);
            surface = &store->surfaces[store->surface_count++];
            strcpy(surface->id, fields[0]);
            strcpy(surface->area, area->id);
            surface->json = strdup(fields[6]);
            surface->policy = strdup(fields[7]);
            if (!surface->json || !surface->policy || !random_digest(surface->nonce))
                return storage_error();
            if (!surface_json(surface->json, surface) || !surface_policy(surface, area, NULL) ||
                !surface_matches_area(surface, area))
                return grant_error(GRANT_INVALID);
        }
        size_t index = (size_t)(surface - store->surfaces);
        if (seen[index] || (*fields[3] && !widget_list(surface, fields[3], NULL)))
            return grant_error(GRANT_INVALID);
        seen[index] = true;
        enum grant_result result = compare_grant(surface, find_grant(store, user->username, fields[0]), fields[2]);
        if (result == GRANT_OK)
            result = set_grant(store, fields[0], user->username, fields[3]);
        if (result != GRANT_OK)
            return grant_error(result);
        if (!next)
            break;
        rows = next;
    }
    return user_mutation_response(save_permissions(accounts, store), user);
}

static int update_user(struct store *store, const struct form *form, const struct user *actor)
{
    const char *username = field(form, FIELD_USERNAME), *action = field(form, FIELD_ACTION);
    if (!identifier(username, true))
        return error_response("400 Bad Request", "Invalid username.");
    struct user *existing = find_user(store, username);
    char *assignments = form->values[FIELD_ASSIGNMENTS];
    if (assignments && (!*assignments || (strcmp(action, "create") && strcmp(action, "save")) ||
        strcmp(field(form, FIELD_ROLE), "surface") ||
        (existing && existing->role == DSP_ROLE_SURFACE && !form->values[FIELD_RECIPIENT_REVISION])))
        return grant_error(GRANT_INVALID);
    if (!strcmp(username, BOOTSTRAP_USER) || (!existing && !strcmp(username, BOOTSTRAP_LOGIN)))
        return error_response("403 Forbidden", "The bootstrap administrator cannot be changed here.");
    if (actor->role != DSP_ROLE_ADMIN && ((existing && !manageable_recipient(existing)) ||
        (form->values[FIELD_ROLE] && strcmp(field(form, FIELD_ROLE), "surface")) ||
        !strcmp(field(form, FIELD_MANAGE_ACCOUNTS), "1")))
        return error_response("403 Forbidden", "Only administrators can change privileged accounts.");
    if (form->values[FIELD_RECIPIENT_REVISION]) {
        enum grant_result result = compare_recipient(existing, field(form, FIELD_RECIPIENT_REVISION));
        if (result != GRANT_OK)
            return grant_error(result);
    }
    if (!strcmp(action, "password") || !strcmp(action, "enabled")) {
        if (!existing)
            return error_response("404 Not Found", "Unknown user.");
        struct user updated = *existing;
        if (!strcmp(action, "password")) {
            const char *password = field(form, FIELD_PASSWORD);
            if (!*password || strnlen(password, PASSWORD_LIMIT + 1) > PASSWORD_LIMIT)
                return error_response("400 Bad Request", "Provide a valid password.");
            if (!make_password_hash(password, updated.hash))
                return storage_error();
        } else {
            const char *enabled = field(form, FIELD_ENABLED);
            if (strcmp(enabled, "0") && strcmp(enabled, "1"))
                return error_response("400 Bad Request", "Invalid account status.");
            updated.enabled = enabled[0] == '1';
            if (updated.enabled == existing->enabled)
                return user_mutation_response(true, existing);
        }
        if (!random_digest(updated.revision))
            return storage_error();
        *existing = updated;
        return user_mutation_response(save_accounts(store), existing);
    }
    if (!strcmp(action, "delete")) {
        if (!existing)
            return error_response("404 Not Found", "Unknown user.");
        bool revoke = existing->role == DSP_ROLE_SURFACE;
        size_t index = (size_t)(existing - store->users);
        free(existing->functions.rows);
        store->user_count--;
        memmove(existing, existing + 1, (store->user_count - index) * sizeof(*existing));
        return mutation_response(revoke ? save_revocation(store, username) : save_accounts(store), false);
    }
    if (!strcmp(action, "create") && existing)
        return error_response("409 Conflict", "This username is already in use.");
    if (strcmp(action, "create") && strcmp(action, "save"))
        return error_response("400 Bad Request", "Invalid user action.");

    const char *area_id = field(form, FIELD_AREA), *enabled = field(form, FIELD_ENABLED), *password = field(form, FIELD_PASSWORD);
    struct user user = {0};
    bool keep_enabled = existing && !form->values[FIELD_ENABLED];
    if (!parse_role(field(form, FIELD_ROLE), &user.role) || (!keep_enabled && strcmp(enabled, "0") && strcmp(enabled, "1")) ||
        (role_uses_area(user.role) ? !identifier(area_id, false) : *area_id != '\0') ||
        !area_allows_role(find_area(store, area_id), user.role) ||
        (!existing && !*password) || strnlen(password, PASSWORD_LIMIT + 1) > PASSWORD_LIMIT)
        return error_response("400 Bad Request", "Invalid role, area, account status or password.");
    if (!existing && store->user_count == USER_LIMIT + 1)
        return error_response("409 Conflict", "The account limit has been reached.");

    strcpy(user.username, username);
    strcpy(user.area, area_id);
    user.enabled = keep_enabled ? existing->enabled : enabled[0] == '1';
    if (*password) {
        if (!make_password_hash(password, user.hash))
            return storage_error();
    } else {
        strcpy(user.hash, existing->hash);
    }
    const char *management = field(form, FIELD_MANAGE_ACCOUNTS);
    if ((form->values[FIELD_MANAGE_ACCOUNTS] && strcmp(management, "0") && strcmp(management, "1")) ||
        (user.role != DSP_ROLE_SURFACE && (*field(form, FIELD_FUNCTIONS) || !strcmp(management, "1"))))
        return error_response("400 Bad Request", "Invalid account permissions.");

    struct function_list proposed = {0};
    if (user.role == DSP_ROLE_SURFACE) {
        if (existing) {
            user.functions = existing->functions;
            user.manage_accounts = existing->manage_accounts;
        }
        if (form->values[FIELD_MANAGE_ACCOUNTS])
            user.manage_accounts = management[0] == '1';
        if (form->values[FIELD_FUNCTIONS]) {
            if (!read_function_form(&proposed, form->values[FIELD_FUNCTIONS], &user.functions)) {
                free(proposed.rows);
                return error_response("400 Bad Request", "Invalid function permissions.");
            }
            user.functions = proposed;
        }
    }

    // Persist the revocation and account update together. Stale sessions cannot survive a partial write.
    if (!existing || *password || user.enabled != existing->enabled || user.role != existing->role ||
        strcmp(user.area, existing->area) || user.manage_accounts != existing->manage_accounts ||
        !same_functions(&user.functions, &existing->functions)) {
        if (!random_digest(user.revision)) {
            free(proposed.rows);
            return storage_error();
        }
    } else {
        strcpy(user.revision, existing->revision);
    }
    bool revoke = existing && existing->role == DSP_ROLE_SURFACE && user.role != DSP_ROLE_SURFACE;
    bool publish = actor->role == DSP_ROLE_ADMIN;
    if (!existing)
        existing = &store->users[store->user_count++];
    else if (existing->functions.rows != user.functions.rows)
        free(existing->functions.rows);
    *existing = user;
    if (!assignments)
        return user_mutation_response(revoke ? save_revocation(store, username) : save_accounts(store), existing);
    struct surface_store *surfaces = load_surface_store(store->base, NULL);
    if (!surfaces)
        return storage_error();
    int result = save_assignments(store, surfaces, existing, publish, assignments);
    free_surface_store(surfaces);
    return result;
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
        struct surface_store *surfaces = load_surface_store(store->base, "");
        if (!surfaces)
            return storage_error();
        bool published = false;
        for (size_t i = 0; i < surfaces->surface_count; i++)
            published |= !strcmp(surfaces->surfaces[i].area, id);
        free_surface_store(surfaces);
        if (published)
            return error_response("409 Conflict", "Remove the area's published surfaces first.");
        size_t index = (size_t)(existing - store->areas);
        store->area_count--;
        memmove(existing, existing + 1, (store->area_count - index) * sizeof(*existing));
        return mutation_response(save_accounts(store), false);
    }
    if (!strcmp(action, "create") && existing)
        return error_response("409 Conflict", "This area ID is already in use.");
    if (strcmp(action, "create") && strcmp(action, "save"))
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

enum endpoint { LOGIN, LOGOUT, SESSION, USERS, AREAS, SURFACES, SURFACE_GRANTS, SURFACE_CATALOG, UNKNOWN_ENDPOINT };

static enum endpoint account_endpoint(const char *path)
{
    static const char *const paths[] = {
        "/v1/account/login", "/v1/account/logout", "/v1/account/session", "/v1/account/users", "/v1/account/areas",
        "/v1/account/surfaces", "/v1/account/surface-grants", "/v1/account/surface-catalog"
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
    bool admin = principal.user->role == DSP_ROLE_ADMIN;
    bool manage = principal.user->manage_accounts &&
        (endpoint == USERS || endpoint == SURFACE_GRANTS || (!post && (endpoint == AREAS || endpoint == SURFACE_CATALOG)));
    bool operator_list = !post && endpoint == SURFACES && principal.user->role == DSP_ROLE_SURFACE;
    if (!admin && !manage && !operator_list)
        return error_response("403 Forbidden", "Administrator access is required.");
    if (!valid_form)
        return error_response("400 Bad Request", "Invalid account form.");
    if (endpoint == USERS)
        return post ? update_user(store, form, principal.user) : list_users(store);
    if (endpoint == AREAS)
        return post ? update_area(store, form) : list_areas(store);
    struct surface_store *surfaces = load_surface_store(store->base, NULL);
    if (!surfaces)
        return storage_error();
    if (!post) {
        /* Large JSON responses stream from the loaded snapshot. */
        close(store->lock);
        store->lock = -1;
    }
    int result;
    if (endpoint == SURFACE_GRANTS)
        result = post ? update_grant(store, surfaces, form, principal.user) : list_grants(store, surfaces);
    else
        result = post ? update_surface(store, surfaces, form) :
            list_surfaces(store, surfaces, principal.user, admin || endpoint == SURFACE_CATALOG);
    free_surface_store(surfaces);
    return result;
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
    bool allow_post = endpoint != SESSION && endpoint != SURFACE_CATALOG, allow_get = endpoint != LOGIN && endpoint != LOGOUT;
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
    char digest[SHA256_HEX_SIZE + 1];
    const char *session = cookie_digest(getenv("HTTP_COOKIE"), digest) ? digest : NULL;
    if (!session && endpoint != LOGIN && endpoint != LOGOUT)
        return unauthorized();
    struct form form = {0};
    char body[FORM_LIMIT + 1], *allocation = NULL;
    size_t limit = endpoint == USERS ? USER_FORM_LIMIT + SURFACE_FORM_LIMIT : endpoint == SURFACES ? SURFACE_FORM_LIMIT :
        endpoint == SURFACE_GRANTS ? GRANT_FORM_LIMIT : FORM_LIMIT;
    size_t field_limit = endpoint == USERS ? FIELD_JSON : limit == FORM_LIMIT ? FIELD_RECIPIENT_REVISION : FIELD_COUNT;
    bool valid_form = !post || read_form(&form, limit == FORM_LIMIT ? body : NULL, limit, field_limit, &allocation);
    if (endpoint == LOGIN) {
        if (!valid_form)
            return error_response("400 Bad Request", "Invalid account form.");
        return sign_in(base, runtime, &form, session);
    }
    struct store store = {.base = -1, .runtime = -1, .lock = -1};
    int result = lock_store(&store, base, runtime, post) && load_accounts(&store) && load_sessions(&store) ?
        respond_account(&store, endpoint, post, &form, valid_form, session, session_time()) : storage_error();
    close_store(&store);
    free(allocation);
    return result;
}
