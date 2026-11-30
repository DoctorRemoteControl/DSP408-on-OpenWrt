#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <linux/hidraw.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

static const unsigned char descriptor[] = {
    0x05, 0x01, 0x09, 0x00, 0xa1, 0x01, 0x15, 0x00, 0x25, 0xff, 0x19, 0x01, 0x29, 0x08,
    0x95, 0x40, 0x75, 0x08, 0x81, 0x02, 0x19, 0x01, 0x29, 0x08, 0x91, 0x02, 0xc0
};
static int hidraw_fd = -1;

int __real_open(const char *path, int flags, ...);
ssize_t __real_readlink(const char *path, char *buffer, size_t size);

ssize_t __wrap_readlink(const char *path, char *buffer, size_t size)
{
    if (strcmp(path, "/dev/dsp408/stage-test") == 0) {
        const char *target = getenv("DSP408_TEST_USB_ALIAS_TARGET");
        if (target != NULL) {
            size_t length = strnlen(target, size);
            memcpy(buffer, target, length);
            return (ssize_t)length;
        }
    }
    return __real_readlink(path, buffer, size);
}

int __wrap_open(const char *path, int flags, ...)
{
    if (strcmp(path, "/dev/hidraw999999991") == 0) {
        const char *inherited = getenv("DSP408_TEST_HIDRAW_FD");
        if (inherited != NULL)
            return hidraw_fd = fcntl(atoi(inherited), F_DUPFD_CLOEXEC, 0);
        errno = ENOENT;
        return -1;
    }
    if ((flags & O_CREAT) != 0) {
        va_list args;
        va_start(args, flags);
        int mode = va_arg(args, int);
        va_end(args);
        return __real_open(path, flags, mode);
    }
    return __real_open(path, flags);
}

int __wrap_ioctl(int fd, unsigned long request, ...)
{
    va_list args;
    va_start(args, request);
    int status = 0;
    if (fd == hidraw_fd) {
        if (request == HIDIOCGRAWINFO) {
            struct hidraw_devinfo *info = va_arg(args, struct hidraw_devinfo *);
            *info = (struct hidraw_devinfo){ .bustype = 3, .vendor = 0x0168, .product = 0x0821 };
        } else if (request == HIDIOCGRDESCSIZE) {
            int *size = va_arg(args, int *);
            *size = sizeof(descriptor);
        } else if (request == HIDIOCGRDESC) {
            struct hidraw_report_descriptor *report = va_arg(args, struct hidraw_report_descriptor *);
            report->size = sizeof(descriptor);
            memcpy(report->value, descriptor, sizeof(descriptor));
            if (getenv("DSP408_TEST_HIDRAW_BAD_DESCRIPTOR") != NULL)
                report->value[15] = 0x20;
        } else if (request == HIDIOCGRAWPHYS(127)) {
            char *physical = va_arg(args, char *);
            const char *name = getenv("DSP408_TEST_HIDRAW_PHYS");
            if (name == NULL)
                name = "usb-fixture/input0";
            size_t length = strnlen(name, 126);
            memcpy(physical, name, length);
            physical[length] = '\0';
            status = (int)length + 1;
        } else {
            status = -1;
        }
    } else {
        status = -1;
    }
    va_end(args);
    if (status < 0)
        errno = ENOTTY;
    return status;
}
