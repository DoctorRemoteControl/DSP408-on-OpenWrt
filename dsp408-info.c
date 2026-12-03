#define _POSIX_C_SOURCE 200809L

#include "dsp408.h"
#include "dsp408-accounts.h"
#include "dsp408-broker.h"

#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#define CHANNEL_BIT(channel) (1u << (channel))
enum {
    ALL_CHANNELS_MASK = CHANNEL_BIT(CHANNEL_COUNT) - 1u,
    INPUT_CHANNELS_MASK = CHANNEL_BIT(OUT_1) - 1u,
    OUTPUT_CHANNELS_MASK = ALL_CHANNELS_MASK & ~INPUT_CHANNELS_MASK,
    FIR_GENERATOR_CHANNELS_MASK = CHANNEL_BIT(OUT_1) | CHANNEL_BIT(OUT_2) | CHANNEL_BIT(OUT_8)
};

const char supported_firmware[] = "FIR408 V0113P";
const char fir408_v0115p_firmware[] = "FIR408 V0115P";
const char dsp408_v0104_firmware[] = "DSP408 V0104";
const char dsp408_v0104p_firmware[] = "DSP408 V0104P";

const struct setting settings[SET_FIR_MODE + 1] = {
    [SET_GAIN] = { "--set-gain", "Gain", WRITE_GAIN, 4, ALL_CHANNELS_MASK },
    [SET_MUTE] = { "--set-mute", "Mute", WRITE_MUTE, 3, ALL_CHANNELS_MASK },
    [SET_DELAY] = { "--set-delay", "Delay", WRITE_DELAY, 4, ALL_CHANNELS_MASK },
    [SET_PHASE] = { "--set-phase", "Phase", WRITE_PHASE, 3, ALL_CHANNELS_MASK },
    [SET_ROUTE] = { "--set-route", "Route", WRITE_ROUTE, 3, OUTPUT_CHANNELS_MASK },
    [SET_MATRIX_GAIN] = { "--set-matrix-gain", "Matrix-Gain", WRITE_MATRIX_GAIN, 5, OUTPUT_CHANNELS_MASK },
    [SET_LIMITER] = { "--set-limiter", "Limiter", WRITE_LIMITER, 2 + LIMITER_RECORD_SIZE, OUTPUT_CHANNELS_MASK },
    [SET_PEQ] = { "--set-peq", "PEQ", WRITE_PEQ, 4 + PEQ_RECORD_SIZE, ALL_CHANNELS_MASK },
    [SET_CROSSOVER] = { "--set-crossover", "Crossover", WRITE_CROSSOVER_HP, 6, OUTPUT_CHANNELS_MASK },
    [SET_GATE] = { "--set-gate", "Gate", WRITE_GATE, 2 + GATE_RECORD_SIZE, INPUT_CHANNELS_MASK },
    [SET_INPUT_COMPRESSOR] = { "--set-input-compressor", "Compressor", WRITE_INPUT_COMPRESSOR,
                               2 + INPUT_COMPRESSOR_RECORD_SIZE, INPUT_CHANNELS_MASK },
    [SET_OUTPUT_COMPRESSOR] = { "--set-output-compressor", "Output Compressor", WRITE_OUTPUT_COMPRESSOR,
                               2 + OUTPUT_COMPRESSOR_RECORD_SIZE, OUTPUT_CHANNELS_MASK },
    [SET_NAME] = { "--set-name", "Name", WRITE_NAME, 2 + CHANNEL_NAME_SIZE, ALL_CHANNELS_MASK },
    [SET_FIR_GENERATOR] = { "--set-fir-generator", "FIR-Generator", WRITE_FIR_GENERATOR,
                            2 + FIR_RECORD_SIZE, FIR_GENERATOR_CHANNELS_MASK },
    [SET_FIR_MODE] = { "--set-fir-mode", "FIR/IIR", WRITE_FIR_MODE, 3, OUTPUT_CHANNELS_MASK },
};

bool setting_supports_channel(enum mode mode, unsigned channel)
{
    if (channel >= CHANNEL_COUNT || mode < SET_GAIN || mode > SET_FIR_MODE)
        return false;
    return (settings[mode].channel_mask & CHANNEL_BIT(channel)) != 0;
}

const char *setting_readback_option(enum mode mode)
{
    static const char *const options[SET_FIR_MODE + 1] = {
        [SET_GAIN] = "--set-gain-json", [SET_MUTE] = "--set-mute-json",
        [SET_DELAY] = "--set-delay-json", [SET_PHASE] = "--set-phase-json",
        [SET_NAME] = "--set-name-json", [SET_CROSSOVER] = "--set-crossover-json",
    };
    return mode >= SET_GAIN && mode <= SET_FIR_MODE ? options[mode] : NULL;
}

static int print_capabilities(void)
{
    printf("{\"firmware\":\"%s\",\"write_channels\":{", supported_firmware);
    for (enum mode mode = SET_GAIN; mode <= SET_FIR_MODE; mode++) {
        if (mode == SET_OUTPUT_COMPRESSOR)
            continue;
        printf("%s\"%s\":[", mode == SET_GAIN ? "" : ",", settings[mode].option);
        const char *separator = "";
        for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
            if (!setting_supports_channel(mode, channel))
                continue;
            printf("%s\"%s\"", separator, channels[channel]);
            separator = ",";
        }
        putchar(']');
    }
    fputs("},\"preset_write\":true,\"fir_import_channels\":[", stdout);
    const char *separator = "";
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        if (fir_import_supported(channel)) {
            printf("%s\"%s\"", separator, channels[channel]);
            separator = ",";
        }
    }
    puts("]}");
    if (fflush(stdout) == EOF || ferror(stdout)) {
        fputs("Failed to write JSON output\n", stderr);
        return 1;
    }
    return 0;
}

#ifdef DSP408_ENABLE_USB
static bool exact_usb_identity(const uint8_t *reply, const char *name, bool trailing_space)
{
    size_t length = strlen(name);
    const uint8_t *wire_name = reply + HEADER_SIZE + 1;
    return reply[4] == 1 + length + trailing_space && memcmp(wire_name, name, length) == 0 &&
           (!trailing_space || wire_name[length] == ' ');
}

static bool exact_mini_identity(const uint8_t *reply, const char *name)
{
    const char *mini = mini_firmware_for(name);
    return mini && exact_usb_identity(reply, mini, false);
}
#endif

static int run(struct session *session, const struct dsp_loan *loan, enum mode mode, bool json,
               unsigned channel, unsigned input, unsigned target,
               const struct dynamics *limiter, const struct gate *gate, const struct input_compressor *compressor,
               const struct peq_band *peq, const struct crossover *crossover,
               const uint8_t channel_name[CHANNEL_NAME_SIZE], const uint8_t fir_record[FIR_RECORD_SIZE],
               const struct preset_store *preset, const char *link_value, const char *link_selection)
{
    uint8_t handshake_frames[HANDSHAKE_FRAME_COUNT][MAX_FRAME_SIZE];
    char name[UINT8_MAX] = { 0 };
    bool link_edit = mode == LINK_EDIT_CAPABILITIES || mode == LINK_EDIT_PREVIEW || mode == LINK_EDIT_APPLY;
    bool capture_handshake = mode == DUMP;
    bool preset_read = mode == PRESETS || mode == PRESET_NAME || mode == ACTIVE_PRESET_SLOT;
#ifdef DSP408_ENABLE_USB
    bool preset_write = mode == RECALL_PRESET || mode == STORE_PRESET;
    bool preset_capabilities = mode == USB_CAPABILITIES || mode == USB_READ_CAPABILITIES;
    capture_handshake |= session->usb && (preset_read || preset_write || link_edit || preset_capabilities);
#endif
    if (loan || session->cached_config) {
        strcpy(name, supported_firmware);
        if (loan && mode == DUMP)
            memcpy(handshake_frames, loan->handshake, sizeof(handshake_frames));
    } else if (read_handshake(session, name, capture_handshake ? handshake_frames : NULL) != 0) {
        return 1;
    }
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(name);
    bool meter_read = mode == METERS || mode == METERS_JSON || mode == CLIP;
    bool compact_read = compact && (meter_read || mode == CROSSOVERS || mode == DUMP);
    bool compact_crossover_write = compact && mode == SET_CROSSOVER;
    bool direct_lan = true;
    bool scalar_write = mode == SET_GAIN || mode == SET_MUTE || mode == SET_DELAY;
    bool dynamics_read = mode == GATES || mode == LIMITERS || mode == OUTPUT_COMPRESSORS;
    bool v0104p = strcmp(name, dsp408_v0104p_firmware) == 0;
    bool v0104p_read = v0104p && (meter_read || mode == CROSSOVERS || dynamics_read);
    bool v0115p_meter_read = meter_read && strcasecmp(name, fir408_v0115p_firmware) == 0;
#ifdef DSP408_ENABLE_USB
    direct_lan = !session->usb;
    if (session->usb && compact && mode == DUMP && !compact->supports_usb_dump)
        compact_read = false;
#endif
    bool compact_lan = compact && direct_lan;
    bool v0104_crossover_write = mode == SET_CROSSOVER && direct_lan && !loan && !session->cached_config &&
                                  strcmp(name, dsp408_v0104_firmware) == 0;
    if (link_edit) {
#ifdef DSP408_ENABLE_USB
        if (session->usb && !exact_mini_identity(handshake_frames[HANDSHAKE_DEVICE_FRAME], name)) {
            fputs("USB link edits require 4x4MINI V010 or 4x4MINIPRO V010.\n", stderr);
            return LINK_EDIT_UNSUPPORTED;
        }
#endif
        return run_channel_link_edit(session, name, mode, link_value, link_selection);
    }
    if (mode == LINKS)
        return read_channel_links(session, name);
    if (mode == TEST_TONE || mode == SET_TEST_TONE_SOURCE || mode == SET_TEST_TONE_SINE) {
        bool v0104 = strcmp(name, dsp408_v0104_firmware) == 0;
        bool mini_read = mode == TEST_TONE && !direct_lan && mini_firmware_for(name) != NULL;
        bool supported = compact_lan || mini_read || (mode == TEST_TONE ? (v0104 || v0104p) : (v0104 && direct_lan));
        if (!supported || loan || session->cached_config) {
            fputs(mode == TEST_TONE ?
                  "Test-tone reads require DSP204 or DSP206 V0104 or V0104P on direct LAN, "
                  "DSP408 V0104 or V0104P on direct LAN or USB, or Mini or Mini Pro V010 on USB.\n" :
                  "Test-tone writes require DSP204 or DSP206 V0104 or V0104P, "
                  "or DSP408 V0104, on direct LAN.\n", stderr);
            return TEST_TONE_UNSUPPORTED;
        }
        if (reset_deadline(session) != 0)
            return 1;
        return run_test_tone(session, name, compact, mode, target, json);
    }
    if (mode == MINI_LINKS) {
#ifdef DSP408_ENABLE_USB
        if (session->usb && mini_firmware_for(name)) {
            if (reset_deadline(session) != 0)
                return 1;
            return read_mini_links(session, name, json);
        }
#endif
        fputs("Link group reads require 4x4MINI V010 or 4x4MINIPRO V010 over USB.\n", stderr);
        return MINI_LINKS_UNSUPPORTED;
    }
#ifdef DSP408_ENABLE_USB
    const char *mini = session->usb ? mini_firmware_for(name) : NULL;
    if (session->usb && (preset_read || preset_write || preset_capabilities)) {
        const uint8_t *identity = handshake_frames[HANDSHAKE_DEVICE_FRAME];
        const char *classic = classic_meter_firmware_for(name);
        bool mini_presets = exact_mini_identity(identity, name);
        // The original non-P V0104 images put one space in the fixed identity field.
        bool classic_presets = classic && exact_usb_identity(identity, classic, classic[strlen(classic) - 1] != 'P');
        bool fir_v0113p = strcmp(name, supported_firmware) == 0 && exact_usb_identity(identity, supported_firmware, false);
        bool fir_v0115p = strcmp(name, fir408_v0115p_firmware) == 0 && exact_usb_identity(identity, fir408_v0115p_firmware, false);
        bool supported = mini_presets || classic_presets || fir_v0113p || fir_v0115p;
        if (preset_capabilities) {
            fputs("{\"transport\":\"usb\",\"firmware\":", stdout);
            print_json_string(name);
            printf(",\"preset_write\":%s,\"fir_import_channels\":[],"
                   "\"write_channels\":{\"--set-gain\":[],\"--set-mute\":[]},\"preset_slots\":[",
                   supported && mode == USB_CAPABILITIES ? "true" : "false");
            if (supported) {
                fputs("\"F00\"", stdout);
                unsigned slots = preset_slot_count(name);
                for (unsigned slot = 1; slot <= slots; slot++)
                    printf(",\"U%02u\"", slot);
            }
            puts("]}");
            return 0;
        }
        if (!supported) {
            fprintf(stderr, "USB preset %s requires supported firmware.\n",
                    preset_read ? "read" : mode == RECALL_PRESET ? "recall" : "store");
            return 1;
        }
        unsigned slots = preset_slot_count(name);
        if (target > slots) {
            fprintf(stderr, "Preset slot on %s must be U%02u or lower.\n", name, slots);
            return 2;
        }
        if (reset_deadline(session) != 0)
            return 1;
        if (preset_write) {
            session->usb_preset_mode = mode;
            session->usb_preset_slots = slots;
            session->usb_preset_name_echo = !fir_v0113p;
        }
        if (mode == RECALL_PRESET)
            return recall_usb_preset(session, name, target, preset->previous_name);
        if (mode == STORE_PRESET)
            return store_usb_preset(session, name, target, preset);
        if (mode == PRESETS)
            return read_presets(session, name, json);
        if (mode == PRESET_NAME)
            return read_preset_name(session, name, target, json);
        return read_active_preset_slot(session, name);
    }
    if (mini && mode == LIMITERS) {
        fputs("Mini Limit is a compressor ratio mode. Use --output-compressors.\n", stderr);
        return 1;
    }
    if (mini && (meter_read || mode == DUMP || mode == CHANNELS || mode == NAMES ||
                 mode == STATUS || mode == CHANNEL_STATUS ||
                 mode == MATRIX || mode == CROSSOVERS || mode == PEQ || mode == GATES || mode == OUTPUT_COMPRESSORS)) {
        if (reset_deadline(session) != 0)
            return 1;
        if (mode == DUMP)
            return dump_configuration(session, handshake_frames, mini);
        if (mode == CHANNELS)
            return read_channels(session, mini);
        if (mode == STATUS || mode == CHANNEL_STATUS)
            return read_status(session, mini, mode == STATUS);
        if (mode == NAMES)
            return read_names(session, mini);
        if (mode == MATRIX)
            return read_matrix(session, mini, json);
        if (mode == CROSSOVERS)
            return read_crossovers(session, mini, json);
        if (mode == PEQ)
            return read_peq(session, mini, channel, json);
        if (mode == GATES)
            return read_gates(session, mini, json);
        if (mode == OUTPUT_COMPRESSORS)
            return read_output_dynamics(session, mini, true, json);
        return mode == METERS_JSON ? write_meters_json(session, mini, stdout, UINT8_MAX, NULL)
                                   : read_meters(session, mini, mode == CLIP);
    }
    if (session->usb && (mode == NAMES || mode == PEQ)) {
        fprintf(stderr, "USB %s reads require 4x4MINI V010 or 4x4MINIPRO V010.\n",
                mode == NAMES ? "name" : "PEQ");
        return 1;
    }
    if (session->usb && mode != IDENTIFY && strcmp(name, supported_firmware) != 0 &&
        strcmp(name, dsp408_v0104_firmware) != 0 && !compact_read && !v0104p_read && !v0115p_meter_read) {
        fprintf(stderr, "Firmware %s: USB configuration and meter reads require %s or %s.\n",
                name, supported_firmware, dsp408_v0104_firmware);
        return 1;
    }
    if (session->usb && dynamics_read && !v0104p) {
        fputs("USB dynamics reads require DSP408 V0104P.\n", stderr);
        return 1;
    }
#endif
    if (!compact_lan && (mode == SET_OUTPUT_COMPRESSOR || (mode == OUTPUT_COMPRESSORS && !v0104p))) {
        fprintf(stderr, "Firmware %s: output compressor %s require DSP204 or DSP206 V0104 or V0104P on LAN%s.\n",
                name, mode == SET_OUTPUT_COMPRESSOR ? "writes" : "reads",
                mode == SET_OUTPUT_COMPRESSOR ? "" : " or DSP408 V0104P");
        return 1;
    }
    if (mode >= CHANNELS) {
        int identity_match = mode == DUMP ? strcmp(name, supported_firmware) : strcasecmp(name, supported_firmware);
        bool v0104 = (mode == DUMP ? strcmp(name, dsp408_v0104_firmware)
                                   : strcasecmp(name, dsp408_v0104_firmware)) == 0;
        bool channel_read = mode == CHANNELS || mode == STATUS || mode == CHANNEL_STATUS;
        bool peq_operation = mode == PEQ || mode == SET_PEQ;
        bool matrix_operation = mode == MATRIX || mode == SET_ROUTE || mode == SET_MATRIX_GAIN;
        bool dynamics_write = mode == SET_GATE || mode == SET_LIMITER || mode == SET_OUTPUT_COMPRESSOR;
        bool supports_compact_lan = compact_lan && (channel_read || scalar_write || peq_operation || matrix_operation ||
                                                   dynamics_read || dynamics_write);
        bool supports_v0104 = channel_read || preset_read || mode == DUMP || mode == METERS_JSON ||
                              mode == MATRIX || mode == CROSSOVERS || mode == CLIP;
        if (identity_match != 0 && !(v0104 && supports_v0104) &&
            !compact_read && !compact_crossover_write && !v0104_crossover_write && !supports_compact_lan &&
            !v0104p_read && !v0115p_meter_read) {
            const char *operation = "Channel state reads and writes";
            if (mode == DUMP)
                operation = "Configuration dumps";
            else if (mode == CLIP)
                operation = "CLIP queries";
            else if (mode == METERS_JSON)
                operation = "JSON meter queries";
            else if (channel_read)
                operation = "Channel state reads";
            else if (preset_read)
                operation = "Preset reads";
            else if (mode == MATRIX)
                operation = "Matrix reads";
            else if (mode == CROSSOVERS)
                operation = "Crossover reads";
            else if (dynamics_read)
                operation = "Dynamics reads";
            else if (peq_operation)
                operation = "Parametric EQ operations";
            else if (mode == FIR_WINDOW || mode == FIR_WINDOWS || mode == FIR_BACKUP)
                operation = "FIR window queries";
            fprintf(stderr, "Firmware %s: %s require %s", name, operation, supported_firmware);
            if (supports_v0104)
                fprintf(stderr, " or %s", dsp408_v0104_firmware);
            if (mode == CROSSOVERS || dynamics_read || meter_read)
                fprintf(stderr, " or %s", dsp408_v0104p_firmware);
            if (mode == CLIP || mode == METERS_JSON)
                fprintf(stderr, " or %s", fir408_v0115p_firmware);
            fputs(".\n", stderr);
            return 1;
        }
        if (reset_deadline(session) != 0)
            return 1;
        if (mode == DUMP)
            return dump_configuration(session, handshake_frames, name);
        if (mode == CLIP)
            return read_meters(session, name, true);
        if (mode == METERS_JSON) {
            const char *profile = supported_firmware;
            if (compact)
                profile = compact->firmware;
            else if (v0104)
                profile = dsp408_v0104_firmware;
            else if (v0104p)
                profile = dsp408_v0104p_firmware;
            else if (v0115p_meter_read)
                profile = fir408_v0115p_firmware;
            return write_meters_json(session, profile, stdout, UINT8_MAX, NULL);
        }
        if (mode == CHANNELS)
            return read_channels(session, name);
        if (mode == STATUS || mode == CHANNEL_STATUS)
            return read_status(session, name, mode == STATUS);
        if (mode == MATRIX)
            return read_matrix(session, name, json);
        if (mode == LIMITERS || mode == OUTPUT_COMPRESSORS)
            return read_output_dynamics(session, name, mode == OUTPUT_COMPRESSORS, json);
        if (mode == GATES)
            return read_gates(session, name, json);
        if (mode == INPUT_COMPRESSORS)
            return read_input_compressors(session, name, json);
        if (mode == PEQ)
            return read_peq(session, name, channel, json);
        if (mode == CROSSOVERS)
            return read_crossovers(session, name, json);
        if (mode == FIR)
            return read_fir(session, name, json);
        if (mode == FIR_WINDOW)
            return read_fir_window(session, target);
        if (mode == FIR_WINDOWS)
            return read_fir_windows(session, channel);
        if (mode == FIR_FILE_NAME || mode == FIR_BACKUP)
            return read_fir_file(session, name, channel, mode == FIR_BACKUP);
        if (mode == FIR_MODE)
            return read_fir_mode(session, name, channel, json);
        if (mode == PRESETS)
            return read_presets(session, name, json);
        if (mode == PRESET_NAME)
            return read_preset_name(session, name, target, json);
        if (mode == ACTIVE_PRESET_SLOT)
            return read_active_preset_slot(session, name);
        if (mode == RECALL_PRESET)
            return recall_preset(session, target, preset->previous_name);
        if (mode == STORE_PRESET)
            return store_preset(session, target, preset);
        if (mode == NAMES)
            return read_names(session, name);
        if (compact_lan && dynamics_write)
            return write_compact_dynamics(session, compact, mode, channel, gate, limiter);
        if (mode == SET_LIMITER)
            return write_limiter(session, channel, limiter);
        if (mode == SET_GATE)
            return write_gate(session, channel, gate);
        if (mode == SET_INPUT_COMPRESSOR)
            return write_input_compressor(session, channel, compressor);
        if (mode == SET_PEQ)
            return compact_lan ? write_compact_peq(session, compact, channel, input, peq)
                               : write_peq(session, channel, input, peq);
        if (mode == SET_CROSSOVER) {
            if (compact_crossover_write)
                return write_compact_crossover(session, compact, channel, input, crossover, json);
            if (!v0104_crossover_write && !setting_supports_channel(mode, channel)) {
                fputs("Crossover writes on this firmware require an output channel.\n", stderr);
                return 2;
            }
            return write_crossover(session, channel, input, crossover, v0104_crossover_write, json);
        }
        if (mode == SET_NAME)
            return write_name(session, channel, channel_name, json);
        if (mode == SET_FIR_GENERATOR)
            return write_fir_generator(session, channel, fir_record);
        if (compact_lan && scalar_write)
            return write_compact_scalar(session, compact, mode, channel, target, json);
        if (mode == SET_ROUTE || mode == SET_MATRIX_GAIN)
            return write_matrix(session, compact, mode, channel, input, target);
        return write_setting(session, mode, channel, target, json);
    }
    if (mode == METERS)
        return read_meters(session, name, false);
    printf("DSP: %s\n", name);
    return 0;
}

unsigned find_channel(const char *name, size_t length)
{
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        if (strlen(channels[channel]) == length && strncasecmp(name, channels[channel], length) == 0)
            return channel;
    }
    return CHANNEL_COUNT;
}

static bool parse_route(const char *text, unsigned *mask)
{
    *mask = 0;
    if (strcmp(text, "off") == 0)
        return true;

    for (;;) {
        size_t length = strcspn(text, "+");
        unsigned input = find_channel(text, length);
        if (input > IN_D || (*mask & (1u << input)) != 0) {
            fputs("Route must be off or a list of inputs from InA through InD without duplicates (e.g. InA+InD).\n",
                  stderr);
            return false;
        }
        *mask |= 1u << input;
        if (text[length] == '\0')
            return true;
        text += length + 1;
    }
}

bool parse_setting(enum mode mode, const char *name, const char *input_name,
                          const char *text, unsigned *channel, unsigned *input, unsigned *target)
{
    *channel = find_channel(name, strlen(name));
    if (mode == SET_ROUTE || mode == SET_MATRIX_GAIN) {
        if (!setting_supports_channel(mode, *channel)) {
            fputs("Invalid output. Use Out1 through Out8.\n", stderr);
            return false;
        }
        if (mode == SET_ROUTE)
            return parse_route(text, target);
        *input = find_channel(input_name, strlen(input_name));
        if (*input > IN_D) {
            fputs("Invalid input. Use InA through InD.\n", stderr);
            return false;
        }
    } else if (!setting_supports_channel(mode, *channel)) {
        fputs("Invalid channel. Use InA through InD or Out1 through Out8.\n", stderr);
        return false;
    }
    if (mode == SET_MUTE) {
        if (strcmp(text, "on") != 0 && strcmp(text, "off") != 0) {
            fputs("Mute must be on or off.\n", stderr);
            return false;
        }
        *target = strcmp(text, "on") == 0;
        return true;
    }
    if (mode == SET_PHASE) {
        if (strcmp(text, "normal") != 0 && strcmp(text, "inverted") != 0) {
            fputs("Phase must be normal or inverted.\n", stderr);
            return false;
        }
        *target = strcmp(text, "inverted") == 0;
        return true;
    }

    if (mode == SET_DELAY) {
        double value;
        if (!parse_decimal(text, &value) || !(value >= 0.0 && value <= DELAY_MS_MAX)) {
            fputs("Delay must be a decimal number between 0 and 680 ms.\n", stderr);
            return false;
        }
        // The FIR408 editor truncates the scaled value entered in milliseconds.
        *target = (unsigned)(value * DELAY_STEPS_PER_MS);
        // A binary64 product can round up to the next tick before truncation.
        if (value < (double)*target / DELAY_STEPS_PER_MS)
            (*target)--;
        return true;
    }
    if (mode == SET_MATRIX_GAIN) {
        struct db_input db;
        if (!parse_db(text, -60, 0, &db)) {
            fputs("Matrix-Gain must be a decimal number between -60 and 0 dB.\n", stderr);
            return false;
        }
        // Both matrix editors truncate typed dB toward zero on their fader scale.
        int tenths = db.hundredths / 10;
        int position = tenths < -200 ? -200 + (tenths + 200) / 5 : tenths;
        *target = (unsigned)(position + MATRIX_GAIN_RAW_MAX);
        return true;
    }
    if (parse_gain_raw(text, target))
        return true;
    fputs("Gain must be a decimal number between -60 and +12 dB.\n", stderr);
    return false;
}

static bool parse_name(const char *text, uint8_t name[CHANNEL_NAME_SIZE])
{
    size_t length = strlen(text);
    if (length > CHANNEL_NAME_SIZE)
        return false;
    for (size_t i = 0; i < length; i++) {
        if (!printable_ascii((uint8_t)text[i]))
            return false;
    }
    memcpy(name, text, length);
    return true;
}

static bool parse_preset_selector(const char *text, enum mode mode, bool usb, unsigned *slot)
{
    if ((mode == PRESET_NAME && strcasecmp(text, "active") == 0) ||
        (mode == RECALL_PRESET && strcasecmp(text, "F00") == 0)) {
        *slot = 0;
        return true;
    }
    unsigned max_slot = usb ? MINI_PRESET_COUNT : mode == PRESET_NAME ? V0104_PRESET_COUNT : PRESET_COUNT;
    if (strlen(text) == 3 && (text[0] == 'U' || text[0] == 'u'))
        return parse_integer(text + 1, "Preset slot", 1, max_slot, slot);
    if (mode == PRESET_NAME)
        fprintf(stderr, "Preset must be active or U01 through U%02u.\n", max_slot);
    else
        fprintf(stderr, "Preset must be %sU01 through U%02u.\n", mode == RECALL_PRESET ? "F00 or " : "", max_slot);
    return false;
}

int run_dsp_command(int argc, char **argv, const struct dsp_loan *loan, struct dsp_capture *capture,
                    const uint8_t *cached_config)
{
    const char *option = argc > 1 ? argv[1] : "";
    static const struct {
        const char *json, *text;
    } json_options[] = {
        { "--matrix-json", "--matrix" },
        { "--mini-links-json", "--mini-links" },
        { "--limiters-json", "--limiters" },
        { "--gates-json", "--gates" },
        { "--input-compressors-json", "--input-compressors" },
        { "--output-compressors-json", "--output-compressors" },
        { "--peq-json", "--peq" },
        { "--crossovers-json", "--crossovers" },
        { "--fir-json", "--fir" },
        { "--fir-mode-json", "--fir-mode" },
        { "--presets-json", "--presets" },
        { "--test-tone-json", "--test-tone" },
        { "--set-test-tone-source-json", "--set-test-tone-source" },
        { "--set-test-tone-sine-json", "--set-test-tone-sine" },
        { "--preset-name-json", "--preset-name" },
    };
    bool json = false;
    for (size_t i = 0; i < sizeof(json_options) / sizeof(json_options[0]); i++) {
        if (strcmp(option, json_options[i].json) == 0) {
            option = json_options[i].text;
            json = true;
            break;
        }
    }
    bool cgi = strcmp(option, "--cgi") == 0;
    bool meter_daemon = strcmp(option, "--meterd") == 0;
    if (strcmp(option, "--account-cgi") == 0)
        return argc == 5 ? run_account_cgi(argv[2], argv[3], argv[4]) : 2;
    if (strcmp(option, "--account-scope") == 0) {
        struct dsp_account account;
        if (argc != 4 || !dsp_account_session(argv[2], argv[3], getenv("HTTP_COOKIE"), &account))
            return 1;
        if (account.role == DSP_ROLE_SURFACE)
            return puts(account.manage_accounts ? "@manager" : "@surface") < 0;
        return puts(account.role == DSP_ROLE_ADMIN ? "*" : account.device) < 0;
    }
    if (strcmp(option, "--control") == 0) {
        if (argc < 5) {
            fputs("Local control requires a lock file, local socket and command.\n", stderr);
            return 2;
        }
        return run_local_control(argv[0], argv[2], argv[3], argc - 4, argv + 4);
    }
    if ((cgi || meter_daemon) && argc >= 3 && strcmp(argv[2], "--usb-device") == 0) {
#ifdef DSP408_ENABLE_USB
        if ((argc != 6 && !(cgi && argc == 7)) || !usb_device_path(argv[3])) {
            fputs("USB service requires a /dev/hidrawN path and its service arguments.\n", stderr);
            return 2;
        }
        if (cgi)
            return run_web_cgi(argv[0], NULL, NULL, argv[4], argv[5], argc == 7 ? argv[6] : NULL, argv[3]);
        return run_meter_daemon(NULL, NULL, argv[4], argv[5], false, argv[3]);
#else
        fputs("USB requires a build with make USB=1.\n", stderr);
        return 2;
#endif
    }
    if (cgi) {
        if (argc != 6 && argc != 7) {
            fputs("CGI requires the DSP address, port, allowed HTTP origin, and lock file.\n", stderr);
            return 2;
        }
        return run_web_cgi(argv[0], argv[2], argv[3], argv[4], argv[5], argc == 7 ? argv[6] : NULL, NULL);
    }
    if (meter_daemon) {
        bool meters_only = argc == 7 && strcmp(argv[6], "--meters-only") == 0;
        if (argc != 6 && !meters_only) {
            fputs("The meter service requires the DSP address, port, lock file, and local socket.\n", stderr);
            return 2;
        }
        return run_meter_daemon(argv[2], argv[3], argv[4], argv[5], !meters_only, NULL);
    }
    if (argc == 2 && strcmp(option, "--capabilities") == 0)
        return print_capabilities();
    bool help = argc == 2 && strcmp(option, "--help") == 0;
    bool guarded_recall = strcmp(option, "--recall-preset-if-name") == 0;
    bool guarded_store = strcmp(option, "--store-preset-if-state") == 0;
    enum mode mode = IDENTIFY;
    int address_arg = 1;
    if (strcmp(option, "--capabilities") == 0) {
        mode = USB_CAPABILITIES;
        address_arg = 2;
    } else if (strcmp(option, "--capabilities-read-only") == 0) {
        mode = USB_READ_CAPABILITIES;
        address_arg = 2;
    } else if (strcmp(option, "--meters") == 0) {
        mode = METERS;
        address_arg = 2;
    } else if (strcmp(option, "--meters-json") == 0) {
        mode = METERS_JSON;
        address_arg = 2;
    } else if (strcmp(option, "--clip") == 0) {
        mode = CLIP;
        address_arg = 2;
    } else if (strcmp(option, "--channels") == 0) {
        mode = CHANNELS;
        address_arg = 2;
    } else if (strcmp(option, "--status") == 0) {
        mode = STATUS;
        address_arg = 2;
    } else if (strcmp(option, "--channel-status") == 0) {
        mode = CHANNEL_STATUS;
        address_arg = 2;
    } else if (strcmp(option, "--matrix") == 0) {
        mode = MATRIX;
        address_arg = 2;
    } else if (strcmp(option, "--limiters") == 0) {
        mode = LIMITERS;
        address_arg = 2;
    } else if (strcmp(option, "--gates") == 0) {
        mode = GATES;
        address_arg = 2;
    } else if (strcmp(option, "--input-compressors") == 0) {
        mode = INPUT_COMPRESSORS;
        address_arg = 2;
    } else if (strcmp(option, "--output-compressors") == 0) {
        mode = OUTPUT_COMPRESSORS;
        address_arg = 2;
    } else if (strcmp(option, "--test-tone") == 0) {
        mode = TEST_TONE;
        address_arg = 2;
    } else if (strcmp(option, "--set-test-tone-source") == 0) {
        mode = SET_TEST_TONE_SOURCE;
        address_arg = 3;
    } else if (strcmp(option, "--set-test-tone-sine") == 0) {
        mode = SET_TEST_TONE_SINE;
        address_arg = 3;
    } else if (strcmp(option, "--peq") == 0) {
        mode = PEQ;
        address_arg = 3;
    } else if (strcmp(option, "--crossovers") == 0) {
        mode = CROSSOVERS;
        address_arg = 2;
    } else if (strcmp(option, "--links-json") == 0) {
        mode = LINKS;
        address_arg = 2;
    } else if (strcmp(option, "--link-edit-capabilities") == 0) {
        mode = LINK_EDIT_CAPABILITIES;
        address_arg = 2;
    } else if (strcmp(option, "--link-edit-preview") == 0) {
        mode = LINK_EDIT_PREVIEW;
        address_arg = 4;
    } else if (strcmp(option, "--link-edit-apply") == 0) {
        mode = LINK_EDIT_APPLY;
        address_arg = 4;
    } else if (strcmp(option, "--mini-links") == 0) {
        mode = MINI_LINKS;
        address_arg = 2;
    } else if (strcmp(option, "--presets") == 0) {
        mode = PRESETS;
        address_arg = 2;
    } else if (strcmp(option, "--active-preset-slot") == 0) {
        mode = ACTIVE_PRESET_SLOT;
        address_arg = 2;
    } else if (strcmp(option, "--preset-name") == 0) {
        mode = PRESET_NAME;
        address_arg = 3;
    } else if (guarded_recall || strcmp(option, "--recall-preset") == 0) {
        mode = RECALL_PRESET;
        address_arg = guarded_recall ? 4 : 3;
    } else if (guarded_store || strcmp(option, "--store-preset") == 0) {
        mode = STORE_PRESET;
        address_arg = guarded_store ? 6 : 5;
    } else if (strcmp(option, "--names") == 0) {
        mode = NAMES;
        address_arg = 2;
    } else if (strcmp(option, "--dump") == 0) {
        mode = DUMP;
        address_arg = 2;
    } else if (strcmp(option, "--fir") == 0) {
        mode = FIR;
        address_arg = 2;
    } else if (strcmp(option, "--fir-window") == 0) {
        mode = FIR_WINDOW;
        address_arg = 4;
    } else if (strcmp(option, "--fir-windows") == 0) {
        mode = FIR_WINDOWS;
        address_arg = 3;
    } else if (strcmp(option, "--fir-file-name") == 0) {
        mode = FIR_FILE_NAME;
        address_arg = 3;
    } else if (strcmp(option, "--fir-backup") == 0) {
        mode = FIR_BACKUP;
        address_arg = 3;
    } else if (strcmp(option, "--import-fir") == 0) {
        mode = FIR_IMPORT;
        address_arg = 5;
    } else if (strcmp(option, "--fir-mode") == 0) {
        mode = FIR_MODE;
        address_arg = 3;
    } else {
        for (enum mode setting = SET_GAIN; setting <= SET_FIR_MODE; setting++) {
            const char *readback = setting_readback_option(setting);
            json = readback && strcmp(option, readback) == 0;
            if (json || strcmp(option, settings[setting].option) == 0) {
                mode = setting;
                address_arg = mode == SET_MATRIX_GAIN ? 5 : 4;
                if (mode == SET_LIMITER || mode == SET_OUTPUT_COMPRESSOR || mode == SET_FIR_GENERATOR)
                    address_arg = 8;
                else if (mode == SET_PEQ)
                    address_arg = 9;
                else if (mode == SET_CROSSOVER)
                    address_arg = 6;
                else if (mode == SET_GATE)
                    address_arg = 7;
                else if (mode == SET_INPUT_COMPRESSOR)
                    address_arg = 10;
                break;
            }
        }
    }
    bool direct = !loan && !cached_config;
    if (help || argc < address_arg + direct || argc > address_arg + 2) {
        FILE *output = help ? stdout : stderr;
        fprintf(output, "Usage: %s [--meters | --meters-json | --clip | --channels | --status | --channel-status | "
                        "--matrix | --matrix-json | "
                        "--limiters | --limiters-json | --gates | --gates-json | --input-compressors | --input-compressors-json | "
                        "--output-compressors | --output-compressors-json | --test-tone | --test-tone-json | "
                        "--crossovers | --crossovers-json | --links-json | --presets | --presets-json | "
                        "--active-preset-slot | --names | --dump | --fir] "
                        "<IPv4-address> [Port]\n"
                        "        %s --capabilities\n"
                        "        %s (--preset-name | --preset-name-json) <active|U01..U20> <IPv4-address> [Port]\n"
                        "        %s --recall-preset <F00|U01..U19> <IPv4-address> [Port]\n"
                        "        %s --recall-preset-if-name <U01..U19> <Expected-Name> <IPv4-address> [Port]\n"
                        "        %s --store-preset <U01..U19> <Name> <Previous-Name> <IPv4-address> [Port]\n"
                        "        %s (--peq | --peq-json) <InA..InD|Out1..Out8> <IPv4-address> [Port]\n"
                        "        %s --set-gain <Channel> <dB> <IPv4-address> [Port]\n"
                        "        %s --set-mute <Channel> <on|off> <IPv4-address> [Port]\n"
                        "        %s --set-delay <Channel> <ms> <IPv4-address> [Port]\n"
                        "        %s --set-phase <Channel> <normal|inverted> <IPv4-address> [Port]\n"
                        "        %s --set-route <Out1..Out8> <InA+InD|off> <IPv4-address> [Port]\n"
                        "        %s --set-matrix-gain <Out1..Out8> <InA..InD> <dB> <IPv4-address> [Port]\n"
                        "        %s --set-limiter <Out1..Out8> <Threshold_dB> <Ratio-index> "
                        "<Attack_ms> <Release_ms> <Knee_dB> <IPv4-address> [Port]\n"
                        "        %s --set-gate <InA..InD> <Threshold_dB> <Attack_ms> <Release_ms> <Hold_ms> "
                        "<IPv4-address> [Port]\n"
                        "        %s --set-input-compressor <InA|InB|InC|InD> <Threshold_dB> <Ratio-index> <Attack_ms> "
                        "<Release_ms> <Knee_dB> <Frequency_Hz> <Type-index> <IPv4-address> [Port]\n"
                        "        %s --set-output-compressor <Out1..Out6> <Threshold_dB> <Ratio-index> <Attack_ms> "
                        "<Release_ms> <Knee_dB> <IPv4-address> [Port]\n"
                        "        %s (--set-test-tone-source | --set-test-tone-source-json) "
                        "<analog|pink|white|sine> <IPv4-address> [Port]\n"
                        "        %s (--set-test-tone-sine | --set-test-tone-sine-json) <0..30> <IPv4-address> [Port]\n"
                        "        %s --set-peq <Channel> <Band> <Frequency_Hz> <Q> <Gain_dB> <Type> "
                        "<on|off> <IPv4-address> [Port]\n"
                        "        %s --set-crossover <InA..InD|Out1..Out8> <hp|lp> <Frequency_Hz> <Mode> <IPv4-address> [Port]\n"
                        "        %s --set-name <Channel> <Name> <IPv4-address> [Port]\n"
                        "        %s --set-fir-generator <Out1|Out2|Out8> <bypass|lowpass|highpass|bandpass> "
                        "<Window> <HP_Hz> <LP_Hz> <Taps> <IPv4-address> [Port]\n"
                        "        %s (--fir-mode | --fir-mode-json) <Out1..Out8> <IPv4-address> [Port]\n"
                        "        %s --set-fir-mode <Out1..Out8> <iir|fir> <IPv4-address> [Port]\n"
                        "        %s --fir-window InA <0..39> <IPv4-address> [Port]\n"
                        "        %s (--fir-windows | --fir-backup) <InA|InB|Out8> <IPv4-address> [Port]\n"
                        "        %s --fir-file-name <Channel> <IPv4-address> [Port]\n"
                        "        %s --import-fir <InA|InB|Out8> <Name> <File|-> <IPv4-address> [Port]\n"
                        "Default port: 9761\n",
                argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0],
                argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0],
                argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0], argv[0]);
        fprintf(output, "        %s --link-edit-capabilities <IPv4-address> [Port]\n"
                        "        %s --link-edit-preview <create|dissolve> <InA+InD|InA> <IPv4-address> [Port]\n"
                        "        %s --link-edit-apply <Plan> --confirm <IPv4-address> [Port]\n",
                argv[0], argv[0], argv[0]);
#ifdef DSP408_ENABLE_USB
        fprintf(output, "USB: %s [--dump | --meters | --meters-json | --clip | --channels | --names | --status | "
                        "--channel-status | --matrix | --matrix-json | --crossovers | --crossovers-json | --links-json | "
                        "--gates | --gates-json | --output-compressors | --output-compressors-json | "
                        "--limiters | --limiters-json | --test-tone | --test-tone-json | "
                        "--presets | --presets-json | --active-preset-slot | --mini-links | --mini-links-json] "
                        "--usb-device /dev/hidrawN\n", argv[0]);
        fprintf(output, "     %s --link-edit-capabilities --usb-device /dev/hidrawN\n"
                        "     %s --link-edit-preview <create|dissolve> <Channels> --usb-device /dev/hidrawN\n"
                        "     %s --link-edit-apply <Plan> --confirm --usb-device /dev/hidrawN\n",
                argv[0], argv[0], argv[0]);
        fprintf(output, "     %s (--peq | --peq-json) <Out1..Out4> --usb-device /dev/hidrawN\n", argv[0]);
        fprintf(output, "     %s (--preset-name | --preset-name-json) <active|U01..U30> --usb-device /dev/hidrawN\n", argv[0]);
        fprintf(output, "     %s --recall-preset <F00|U01..U30> --usb-device /dev/hidrawN\n"
                        "     %s --recall-preset-if-name <U01..U30> <Expected-Name> --usb-device /dev/hidrawN\n"
                        "     %s --store-preset <U01..U30> <Name> <Previous-Name> --usb-device /dev/hidrawN\n"
                        "     %s --store-preset-if-state <U01..U30> <Name> <Previous-Name> <0|1> --usb-device /dev/hidrawN\n"
                        "     %s --capabilities --usb-device /dev/hidrawN\n",
                argv[0], argv[0], argv[0], argv[0], argv[0]);
        fprintf(output, "     %s --cgi --usb-device /dev/hidrawN <origin> <lock-file> [meter-socket]\n"
                        "     %s --meterd --usb-device /dev/hidrawN <lock-file> <meter-socket>\n",
                argv[0], argv[0]);
#endif
        return help ? 0 : 2;
    }

    if (mode == LINK_EDIT_APPLY && strcmp(argv[3], "--confirm") != 0) {
        fputs("Applying a link plan requires --confirm.\n", stderr);
        return 2;
    }

    const char *usb_device = NULL;
    if (direct && strcmp(argv[address_arg], "--usb-device") == 0) {
#ifdef DSP408_ENABLE_USB
        if (argc != address_arg + 2 || loan || capture || cached_config) {
            fputs("USB requires one local /dev/hidrawN device for a direct CLI command.\n", stderr);
            return 2;
        }
        switch (mode) {
        case IDENTIFY: case DUMP: case METERS: case METERS_JSON: case CLIP:
        case CHANNELS: case NAMES: case STATUS: case CHANNEL_STATUS: case MATRIX: case CROSSOVERS:
        case LINKS: case MINI_LINKS: case LINK_EDIT_CAPABILITIES: case LINK_EDIT_PREVIEW: case LINK_EDIT_APPLY:
        case GATES: case LIMITERS: case OUTPUT_COMPRESSORS: case TEST_TONE: case PEQ:
        case PRESETS: case PRESET_NAME: case ACTIVE_PRESET_SLOT: case RECALL_PRESET: case STORE_PRESET:
        case USB_CAPABILITIES: case USB_READ_CAPABILITIES:
            usb_device = argv[address_arg + 1];
            break;
        default:
            fputs("USB supports identification, configuration and meter reads, and supported preset operations. See --help.\n", stderr);
            return 2;
        }
#else
        fputs("USB requires a build with make USB=1.\n", stderr);
        return 2;
#endif
    }
    if ((mode == USB_CAPABILITIES || mode == USB_READ_CAPABILITIES || guarded_store) && usb_device == NULL) {
        fputs("This command requires --usb-device /dev/hidrawN.\n", stderr);
        return 2;
    }

    unsigned channel = 0, input = 0, target = 0;
    struct dynamics limiter = { 0 };
    struct gate gate = { 0 };
    struct input_compressor compressor = { 0 };
    struct peq_band peq = { 0 };
    struct crossover crossover = { 0 };
    struct preset_store preset = { .expected_occupancy = -1 };
    struct fir_import fir_upload;
    uint8_t channel_name[CHANNEL_NAME_SIZE] = { 0 };
    uint8_t fir_record[FIR_RECORD_SIZE] = { 0 };
    if (mode == PEQ || mode == SET_PEQ || mode == SET_NAME) {
        channel = find_channel(argv[2], strlen(argv[2]));
        bool supported = mode == PEQ ? channel < CHANNEL_COUNT : setting_supports_channel(mode, channel);
        if (!supported) {
            fputs("Invalid channel. Use InA through InD or Out1 through Out8.\n", stderr);
            return 2;
        }
        if (mode == SET_PEQ && !parse_peq((const char *const *)(argv + 2), channel, &input, &peq))
            return 2;
        if (mode == SET_NAME && !parse_name(argv[3], channel_name)) {
            fputs("Name must contain at most 8 printable ASCII characters.\n", stderr);
            return 2;
        }
    } else if (mode == PRESET_NAME || mode == RECALL_PRESET || mode == STORE_PRESET) {
        if (!parse_preset_selector(argv[2], mode, usb_device != NULL, &target) ||
            (mode == STORE_PRESET && !parse_preset_store(&preset, argv[3], argv[4])))
            return 2;
        if (guarded_recall) {
            if (target == 0 || !preset_name_valid(argv[3])) {
                fputs("Expected name must contain at most 14 printable ASCII characters and identify a user preset.\n",
                      stderr);
                return 2;
            }
            preset.previous_name = argv[3];
        }
        if (guarded_store) {
            if (strcmp(argv[5], "0") != 0 && strcmp(argv[5], "1") != 0) {
                fputs("Expected occupancy must be 0 or 1.\n", stderr);
                return 2;
            }
            preset.expected_occupancy = argv[5][0] - '0';
        }
    } else if (mode == FIR_WINDOW || mode == FIR_WINDOWS || mode == FIR_FILE_NAME || mode == FIR_BACKUP) {
        channel = find_channel(argv[2], strlen(argv[2]));
        const char *error = NULL;
        if (mode == FIR_WINDOW && channel != IN_A)
            error = "Single FIR window reads are available for InA.\n";
        if ((mode == FIR_WINDOWS || mode == FIR_BACKUP) && !fir_import_supported(channel))
            error = "FIR coefficient reads are available for InA, InB and Out8.\n";
        if (mode == FIR_FILE_NAME && channel >= CHANNEL_COUNT)
            error = "Invalid channel. Use InA through InD or Out1 through Out8.\n";
        if (error) {
            fputs(error, stderr);
            return 2;
        }
        if (mode == FIR_WINDOW && !parse_integer(argv[3], "FIR window", 0, FIR_WINDOW_LAST, &target))
            return 2;
    } else if (mode == FIR_IMPORT) {
        channel = find_channel(argv[2], strlen(argv[2]));
        if (!fir_import_supported(channel)) {
            fputs("FIR import is available for InA, InB and Out8.\n", stderr);
            return 2;
        }
        if (!parse_fir_import(&fir_upload, argv[3], argv[4], 0))
            return 2;
    } else if (mode == SET_TEST_TONE_SOURCE) {
        if (!parse_test_tone_source(argv[2], &target)) {
            fputs("Test-tone source must be analog, pink, white or sine.\n", stderr);
            return 2;
        }
    } else if (mode == SET_TEST_TONE_SINE) {
        if (!parse_integer(argv[2], "Test-tone sine selector", 0, TEST_TONE_SINE_SELECTOR_MAX, &target))
            return 2;
    } else if (mode == SET_LIMITER || mode == SET_OUTPUT_COMPRESSOR) {
        if (!parse_limiter(argv + 2, &channel, &limiter))
            return 2;
    } else if (mode == SET_GATE) {
        if (!parse_gate(argv + 2, &channel, &gate))
            return 2;
    } else if (mode == SET_INPUT_COMPRESSOR) {
        if (!parse_input_compressor(argv + 2, &channel, &compressor))
            return 2;
    } else if (mode == SET_CROSSOVER) {
        if (!parse_crossover(argv + 2, &channel, &input, &crossover))
            return 2;
    } else if (mode == SET_FIR_GENERATOR) {
        if (!parse_fir_generator(argv + 2, &channel, fir_record))
            return 2;
    } else if (mode == FIR_MODE || mode == SET_FIR_MODE) {
        channel = find_channel(argv[2], strlen(argv[2]));
        if (!setting_supports_channel(SET_FIR_MODE, channel)) {
            fputs("Invalid output. Use Out1 through Out8.\n", stderr);
            return 2;
        }
        if (mode == SET_FIR_MODE) {
            if (strcasecmp(argv[3], fir_mode_names[MODE_IIR]) == 0)
                target = MODE_IIR;
            else if (strcasecmp(argv[3], fir_mode_names[MODE_FIR]) == 0)
                target = MODE_FIR;
            else {
                fputs("FIR/IIR mode must be iir or fir.\n", stderr);
                return 2;
            }
        }
    } else if (mode >= SET_GAIN && !parse_setting(mode, argv[2], argv[3], argv[address_arg - 1],
                                                  &channel, &input, &target)) {
        return 2;
    }

    unsigned long port = DEFAULT_PORT;
    if (direct && usb_device == NULL && argc == address_arg + 2) {
        const char *port_arg = argv[address_arg + 1];
        port = strtoul(port_arg, NULL, 10);
        if (strspn(port_arg, "0123456789") != strlen(port_arg) || port == 0 || port > UINT16_MAX) {
            fputs("Port must be a number between 1 and 65535.\n", stderr);
            return 2;
        }
    }

    struct sockaddr_in address = { .sin_family = AF_INET, .sin_port = htons((uint16_t)port) };
    if (direct && usb_device == NULL && inet_pton(AF_INET, argv[address_arg], &address.sin_addr) != 1) {
        fputs("A numeric IPv4 address is required.\n", stderr);
        return 2;
    }

    if (mode == FIR_IMPORT) {
        int status = run_fir_import(&address, channel, &fir_upload);
        if (status == 0) {
            char name[FIR_FILE_NAME_SIZE + 1];
            decode_name(name, fir_upload.name, sizeof(fir_upload.name));
            printf("%s FIR import '%s': verified %u coefficients and the name by readback.\n", channels[channel], name, FIR_IMPORT_TAPS);
        }
        return status;
    }

    struct session session = { .fd = -1, .loan = loan, .capture = capture, .cached_config = cached_config };
#ifdef DSP408_ENABLE_USB
    if (usb_device != NULL) {
        bool link_edit = mode == LINK_EDIT_CAPABILITIES || mode == LINK_EDIT_PREVIEW || mode == LINK_EDIT_APPLY;
        int status = connect_usb_session(&session, usb_device, link_edit || mode == RECALL_PRESET || mode == STORE_PRESET);
        if (status != 0)
            return status;
    } else
#endif
    if (loan)
        session.fd = loan->fd;
    else if (!cached_config && connect_session(&session, &address) != 0)
        return 1;
    int status = run(&session, loan, mode, json, channel, input, target, &limiter, &gate, &compressor,
                     &peq, &crossover, channel_name, fir_record, &preset,
                     mode == LINK_EDIT_APPLY || mode == LINK_EDIT_PREVIEW ? argv[2] : NULL,
                     mode == LINK_EDIT_PREVIEW ? argv[3] : NULL);
    if (!loan && !cached_config)
        close(session.fd);
    return status;
}

int main(int argc, char **argv)
{
    return run_dsp_command(argc, argv, NULL, NULL, NULL);
}
