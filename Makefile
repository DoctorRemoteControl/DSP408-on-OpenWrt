BUILD_DIR ?= build
USB ?= 0
CFLAGS ?= -Os -std=c11 -Wall -Wextra -Wpedantic
C50_HOST ?= archer-c50
C50_BINARY ?= build/openwrt/dsp408-info
SOURCES := dsp408-info.c dsp408-mapping.c dsp408-parse.c dsp408-protocol.c dsp408-state.c dsp408-presets.c dsp408-filters.c dsp408-fir-import.c dsp408-dynamics.c dsp408-test-tone.c dsp408-web.c dsp408-meterd.c dsp408-broker.c dsp408-local.c dsp408-cache.c dsp408-startup.c dsp408-links.c dsp408-sha256.c dsp408-accounts.c
OBJECTS := $(SOURCES:%.c=$(BUILD_DIR)/%.o)
USB_BUILD_DIR := $(BUILD_DIR)/usb
USB_OBJECTS := $(SOURCES:%.c=$(USB_BUILD_DIR)/%.o)

.PHONY: all usb-info test test-browser test-c50 web-preview mini-preview
ifeq ($(USB),1)
all: $(USB_BUILD_DIR)/dsp408-info
else
all: $(BUILD_DIR)/dsp408-info
endif

usb-info: $(BUILD_DIR)/dsp408-usb-info

$(BUILD_DIR)/dsp408-usb-info: dsp408-usb-info.c | $(BUILD_DIR)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) -o $@ $< $(LDLIBS)

$(BUILD_DIR)/dsp408-info: $(OBJECTS)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) -o $@ $^ $(LDLIBS) -lm -lcrypt

$(USB_BUILD_DIR)/dsp408-info: $(USB_OBJECTS)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) -o $@ $^ $(LDLIBS) -lm -lcrypt

$(USB_BUILD_DIR)/test-dsp408-hidraw: $(USB_OBJECTS) tests/hidraw_fixture.c
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) -Wl,--wrap=open,--wrap=ioctl,--wrap=readlink -o $@ $^ $(LDLIBS) -lm -lcrypt

$(BUILD_DIR)/%.o: %.c dsp408.h dsp408-cache.h dsp408-broker.h dsp408-mapping.h | $(BUILD_DIR)
	$(CC) $(CPPFLAGS) $(CFLAGS) -c -o $@ $<

$(USB_BUILD_DIR)/%.o: %.c dsp408.h dsp408-cache.h dsp408-broker.h dsp408-mapping.h | $(USB_BUILD_DIR)
	$(CC) $(CPPFLAGS) $(CFLAGS) -DDSP408_ENABLE_USB -c -o $@ $<

$(foreach dir,$(BUILD_DIR) $(USB_BUILD_DIR),$(addprefix $(dir)/,dsp408-meterd.o dsp408-broker.o dsp408-local.o dsp408-web.o dsp408-protocol.o)): dsp408-daemon.h
$(foreach dir,$(BUILD_DIR) $(USB_BUILD_DIR),$(addprefix $(dir)/,dsp408-broker.o dsp408-startup.o)): dsp408-startup.h
$(foreach dir,$(BUILD_DIR) $(USB_BUILD_DIR),$(addprefix $(dir)/,dsp408-accounts.o dsp408-info.o dsp408-web.o)): dsp408-accounts.h

$(BUILD_DIR) $(USB_BUILD_DIR):
	mkdir -p $@

test: $(BUILD_DIR)/dsp408-info $(USB_BUILD_DIR)/dsp408-info $(USB_BUILD_DIR)/test-dsp408-hidraw
	MINI_PREVIEW_BUILD_DIR="$(abspath $(USB_BUILD_DIR))" python3 tests/test_mini_preview.py -v
	CC="$(CC)" python3 tests/test_usb_info.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' DSP408_USB_TEST_RUNNER='./$(USB_BUILD_DIR)/test-dsp408-hidraw' python3 tests/test_usb_transport.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_info.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_link_edits.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_web.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_meter_service.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_dsp_cache.py -v
	DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_device_registry.py -v
	CC="$(CC)" DSP408_TEST_RUNNER='./$(BUILD_DIR)/dsp408-info' python3 tests/test_accounts.py -v
	CC="$(CC)" python3 tests/test_surface_accounts.py -v
	node --experimental-default-type=module --test tests/test_openwrt_adapter.mjs
	node --experimental-default-type=module --test tests/test_crossover_forms.mjs
	python3 tests/test_ui_contract.py -v
	node --experimental-default-type=module --test tests/test_wlan_language.mjs tests/test_i18n.mjs
	python3 tests/test_update_c50.py -v

test-browser: $(BUILD_DIR)/dsp408-info $(USB_BUILD_DIR)/test-dsp408-hidraw
	DSP408_BROWSER_BINARY="$(abspath $(BUILD_DIR)/dsp408-info)" MINI_PREVIEW_BUILD_DIR="$(abspath $(USB_BUILD_DIR))" node --test tests/*.cjs

mini-preview: $(USB_BUILD_DIR)/test-dsp408-hidraw
	MINI_PREVIEW_BUILD_DIR="$(abspath $(USB_BUILD_DIR))" python3 tests/run_mini_preview.py

test-c50:
	python3 tests/run_c50.py --router="$(C50_HOST)" --binary="$(C50_BINARY)"

web-preview:
	python3 tests/run_web_preview.py --router="$(C50_HOST)" --binary="$(C50_BINARY)"
