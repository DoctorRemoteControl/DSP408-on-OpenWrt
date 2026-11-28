#define _POSIX_C_SOURCE 200809L

#include <ctype.h>
#include <glob.h>
#include <limits.h>
#include <linux/hid.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#ifndef DSP408_HID_SYSFS
#define DSP408_HID_SYSFS "/sys/class/hidraw"
#endif

#ifndef DSP408_HID_DEV
#define DSP408_HID_DEV "/dev"
#endif

enum { HID_BUS_USB = 0x0003, DSP_VENDOR = 0x0168, DSP_PRODUCT = 0x0821, NAME_SIZE = 256 };

static bool read_usb_identity(const char *path, char name[NAME_SIZE])
{
    FILE *file = fopen(path, "r");
    if (file == NULL)
        return false;

    bool matches = false;
    char line[512];
    while (fgets(line, sizeof(line), file) != NULL) {
        if (strncmp(line, "HID_ID=", 7) == 0) {
            unsigned bus, vendor, product;
            char extra;
            matches = sscanf(line + 7, "%x:%x:%x %c", &bus, &vendor, &product, &extra) == 3
                && bus == HID_BUS_USB && vendor == DSP_VENDOR && product == DSP_PRODUCT;
        } else if (strncmp(line, "HID_NAME=", 9) == 0) {
            const char *value = line + 9;
            size_t length = strcspn(value, "\r\n");
            if (length >= NAME_SIZE)
                length = NAME_SIZE - 1;
            for (size_t i = 0; i < length; ++i)
                name[i] = iscntrl((unsigned char)value[i]) ? '?' : value[i];
            name[length] = '\0';
        }
    }
    fclose(file);
    return matches;
}

static void print_report_descriptor(const char *path)
{
    unsigned char descriptor[HID_MAX_DESCRIPTOR_SIZE + 1];
    FILE *file = fopen(path, "rb");
    if (file == NULL) {
        puts("  HID report descriptor: unavailable");
        return;
    }

    size_t length = fread(descriptor, 1, sizeof(descriptor), file);
    bool complete = !ferror(file) && length > 0 && length <= HID_MAX_DESCRIPTOR_SIZE;
    fclose(file);
    if (!complete) {
        puts("  HID report descriptor: unavailable");
        return;
    }

    fputs("  HID report descriptor: ", stdout);
    for (size_t i = 0; i < length; ++i)
        printf("%02x", (unsigned)descriptor[i]);
    putchar('\n');
}

static bool print_device(const char *directory)
{
    char path[PATH_MAX];
    char name[NAME_SIZE] = "";
    int length = snprintf(path, sizeof(path), "%s/device/uevent", directory);
    if (length < 0 || (size_t)length >= sizeof(path) || !read_usb_identity(path, name))
        return false;

    const char *node = strrchr(directory, '/') + 1;
    length = snprintf(path, sizeof(path), "%s/%s", DSP408_HID_DEV, node);
    if (length < 0 || (size_t)length >= sizeof(path))
        return false;

    printf("%s [USB %04x:%04x]\n", name[0] ? name : "USB DSP",
           (unsigned)DSP_VENDOR, (unsigned)DSP_PRODUCT);
    printf("  Device: %s\n", path);
    printf("  Access: read=%s write=%s\n", access(path, R_OK) == 0 ? "yes" : "no",
           access(path, W_OK) == 0 ? "yes" : "no");

    length = snprintf(path, sizeof(path), "%s/device/report_descriptor", directory);
    print_report_descriptor(length >= 0 && (size_t)length < sizeof(path) ? path : "");
    return true;
}

int main(int argc, char **argv)
{
    if (argc != 1) {
        bool help = argc == 2 && strcmp(argv[1], "--help") == 0;
        fprintf(help ? stdout : stderr, "Usage: %s\n", argv[0]);
        return help ? 0 : 2;
    }

    glob_t paths = {0};
    int result = glob(DSP408_HID_SYSFS "/hidraw[0-9]*", GLOB_ERR, NULL, &paths);
    bool found = false;
    if (result == 0) {
        for (size_t i = 0; i < paths.gl_pathc; ++i)
            if (print_device(paths.gl_pathv[i]))
                found = true;
    }
    globfree(&paths);

    if (found)
        return 0;
    if (result != 0 && result != GLOB_NOMATCH)
        fprintf(stderr, "Could not scan Linux HID devices in %s.\n", DSP408_HID_SYSFS);
    else
        fprintf(stderr, "No USB DSP with ID %04x:%04x found.\n",
                (unsigned)DSP_VENDOR, (unsigned)DSP_PRODUCT);
    return 1;
}
