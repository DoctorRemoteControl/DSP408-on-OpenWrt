#ifndef DSP408_H
#define DSP408_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

struct sockaddr_in;
struct dsp_loan;

enum {
    DLE = 0x10, STX = 0x02, ETX = 0x03,
    HANDSHAKE = 0x10, SESSION_CONFIRM = 0x12, DEVICE_INFO = 0x13, SYSTEM_INFO = 0x2c, METER_INFO = 0x40,
    FIR_SYSTEM_INFO_SIZE = 8,
    READ_BLOCK = 0x27, BLOCK_DATA = 0x24, BLOCK_DATA_SIZE = 50, READ_FIR_WINDOW = 0x56,
    FIR_BLOCK_COUNT = 32, FIR_LAST_BLOCK_SIZE = 6,
    MINI_BLOCK_COUNT = 10, MINI_LAST_BLOCK_SIZE = 30, MINI_OUTPUT_COUNT = 4,
    MINI_INPUT_STRIDE = 24, MINI_OUTPUT_STRIDE = 74, MINI_COMPRESSOR_ADDRESS = 170,
    MINI_CONFIG_SIZE = (MINI_BLOCK_COUNT - 1) * BLOCK_DATA_SIZE + MINI_LAST_BLOCK_SIZE,
    V0104_BLOCK_COUNT = 29, V0104_LAST_BLOCK_SIZE = 48,
    V0104_CONFIG_SIZE = (V0104_BLOCK_COUNT - 1) * BLOCK_DATA_SIZE + V0104_LAST_BLOCK_SIZE,
    FIR_CONFIG_SIZE = (FIR_BLOCK_COUNT - 1) * BLOCK_DATA_SIZE + FIR_LAST_BLOCK_SIZE,
    ACTIVE_PRESET_SLOT_CMD = 0x14, RECALL_PRESET_CMD = 0x20, STORE_PRESET_CMD = 0x21, SET_PRESET_NAME_CMD = 0x26,
    PRESET_AVAILABILITY = 0x22, PRESET_DIRECTORY = 0x29,
    PRESET_COUNT = 19, V0104_PRESET_COUNT = 20, MINI_PRESET_COUNT = 30,
    PRESET_NAME_SIZE = 14, ACTIVE_PRESET_NAME_OFFSET = 2,
    PRESET_ALL_SLOTS = (1u << PRESET_COUNT) - 1,
    WRITE_INPUT_COMPRESSOR = 0x30, WRITE_OUTPUT_COMPRESSOR = 0x30,
    WRITE_CROSSOVER_LP = 0x31, WRITE_CROSSOVER_HP = 0x32,
    WRITE_PEQ = 0x33, WRITE_GAIN = 0x34, WRITE_MUTE = 0x35, WRITE_PHASE = 0x36, WRITE_DELAY = 0x38,
    WRITE_TEST_TONE = 0x39,
    WRITE_ROUTE = 0x3a, WRITE_LINK_ROW = 0x3b, WRITE_NAME = 0x3d, WRITE_GATE = 0x3e, WRITE_LIMITER = 0x3f, WRITE_MATRIX_GAIN = 0x41,
    WRITE_FIR_GENERATOR = 0x4b, WRITE_FIR_MODE = 0x4c,
    CHANNEL_NAME_SIZE = 8,
    WRITE_ACK = 0x01,
    GAIN_RAW_MAX = 400, PHASE_RAW_MAX = 1, DELAY_MS_MAX = 680, DELAY_STEPS_PER_MS = 96,
    MATRIX_GAIN_RAW_MAX = 280, ROUTE_MASK_MAX = 0x0f,
    DELAY_RAW_MAX = DELAY_MS_MAX * DELAY_STEPS_PER_MS,
    DYNAMICS_RATIO_MAX = 15, DYNAMICS_ATTACK_MAX = 999,
    DYNAMICS_RELEASE_MIN = 10, DYNAMICS_RELEASE_MAX = 3000, DYNAMICS_KNEE_MAX = 12,
    DYNAMICS_THRESHOLD_MIN = -90, DYNAMICS_THRESHOLD_MAX = 20,
    LIMITER_RECORD_SIZE = 10, OUTPUT_COMPRESSOR_RECORD_SIZE = 10,
    INPUT_RECORD_STRIDE = 138, GATE_OFFSET = 24, INPUT_COMPRESSOR_OFFSET = 128,
    GATE_RECORD_SIZE = 8, GATE_THRESHOLD_MAX = 0, GATE_HOLD_MIN = 10, GATE_HOLD_MAX = 999,
    INPUT_COMPRESSOR_RECORD_SIZE = 14, INPUT_COMPRESSOR_CONTEXT_OFFSET = 12, INPUT_COMPRESSOR_TYPE_MAX = 9,
    PEQ_INPUT_BANDS = 8, PEQ_OUTPUT_BANDS = 9, PEQ_RECORD_SIZE = 6,
    PEQ_GAIN_RAW_MAX = 240, FREQUENCY_RAW_MAX = 300, PEQ_Q_RAW_MAX = 100,
    PEQ_GAIN_MIN = -12, PEQ_GAIN_MAX = 12,
    CROSSOVER_RECORD_SIZE = 8,
    FIR_OUTPUT_RECORD_OFFSET = 596, FIR_OUTPUT_RECORD_STRIDE = 108, FIR_RECORD_SIZE = 8,
    FIR_EXTERNAL = 4, FIR_FILE_NAME_SIZE = 8, FIR_NAME_TABLE_OFFSET = 1460,
    FIR_FILE_NAME_OFFSET = FIR_NAME_TABLE_OFFSET + 4 * FIR_FILE_NAME_SIZE,
    FIR_TAPS_MIN = 256, FIR_TAPS_MAX = 1024, FIR_TAPS_STEP = 32,
    FIR_TAP_INDEX_MAX = (FIR_TAPS_MAX - FIR_TAPS_MIN) / FIR_TAPS_STEP,
    FIR_WINDOW_LAST = 39, FIR_WINDOW_TAPS = 13, FIR_WINDOW_TAIL_TAPS = 5,
    FIR_WINDOW_PREFIX_SIZE = 4, FIR_WINDOW_REPLY_SIZE = FIR_WINDOW_PREFIX_SIZE + 4 * FIR_WINDOW_TAPS,
    FIR_IMPORT_TAPS = FIR_WINDOW_LAST * FIR_WINDOW_TAPS + FIR_WINDOW_TAIL_TAPS,
    FIR_IMPORT_FILE_LIMIT = 32768,
    PHASE_OFFSET = 2, DELAY_OFFSET = 4, IN_A_DELAY_BLOCK = 0x03, MUTE_BLOCK = 0x1c,
    IN_A = 0, IN_B = 1, IN_D = 3, OUT_1 = 4, OUT_2 = 5, OUT_8 = 11, CHANNEL_COUNT = 12,
    OUTPUT_COUNT = OUT_8 - OUT_1 + 1,
    DEFAULT_PORT = 9761, TIMEOUT_MS = 5000,
    HEADER_SIZE = 5, TRAILER_SIZE = 3,
    MAX_FRAME_SIZE = HEADER_SIZE + UINT8_MAX + TRAILER_SIZE
};

enum mode {
    IDENTIFY, METERS, CHANNELS, MATRIX, LIMITERS, GATES, INPUT_COMPRESSORS, OUTPUT_COMPRESSORS, PEQ,
    CROSSOVERS, LINKS, MINI_LINKS, LINK_EDIT_CAPABILITIES, LINK_EDIT_PREVIEW, LINK_EDIT_APPLY, PRESETS, NAMES, DUMP,
    FIR, FIR_MODE, STATUS, CHANNEL_STATUS, PRESET_NAME, ACTIVE_PRESET_SLOT, RECALL_PRESET, STORE_PRESET, CLIP,
    USB_CAPABILITIES, USB_READ_CAPABILITIES,
    FIR_WINDOW, FIR_WINDOWS, FIR_FILE_NAME, FIR_BACKUP, FIR_IMPORT, METERS_JSON,
    TEST_TONE, SET_TEST_TONE_SOURCE, SET_TEST_TONE_SINE,
    SET_GAIN, SET_MUTE, SET_DELAY, SET_PHASE, SET_ROUTE, SET_MATRIX_GAIN, SET_LIMITER, SET_PEQ, SET_CROSSOVER,
    SET_GATE, SET_INPUT_COMPRESSOR, SET_OUTPUT_COMPRESSOR, SET_NAME, SET_FIR_GENERATOR, SET_FIR_MODE
};

enum { HANDSHAKE_INIT_FRAME, HANDSHAKE_DEVICE_FRAME, HANDSHAKE_SYSTEM_FRAME, HANDSHAKE_FRAME_COUNT };
enum { PRESET_SLOT_CHANGED = 3, PRESET_CONTEXT_CHANGED = 20, PRESET_OCCUPANCY_CHANGED = 21 };
enum { FIR_COEFFICIENTS_UNAVAILABLE = 4 };
enum { DSP_SYSTEM_INFO_UNAVAILABLE = 5 };
enum { CROSSOVER_SETTINGS_UNSUPPORTED = 6, CROSSOVER_CHANNEL_LINKED = 7, COMPACT_CHANNEL_LINKED = 8, MATRIX_SETTINGS_UNSUPPORTED = 9 };
enum { COMPACT_DYNAMICS_UNSUPPORTED = 10, COMPACT_TONE_SELECTOR_INVALID = 11, TEST_TONE_UNSUPPORTED = 12 };
enum { LINK_READ_UNSUPPORTED = 13, MINI_LINKS_UNSUPPORTED = 14,
       LINK_EDIT_UNSUPPORTED = 15, LINK_EDIT_CONFLICT = 16, LINK_EDIT_TAP_LIMIT = 17, LINK_EDIT_INTERRUPTED = 18 };
enum { MATRIX_ROW_CHANGED = 19, PEQ_BAND_CHANGED = 20, PEQ_SETTINGS_UNSUPPORTED = 21 };
enum { FADER_CONTEXT_CHANGED = 22 };
enum { SHA256_HEX_SIZE = 64 };
enum { TEST_TONE_SINE_SELECTOR_MAX = 30 };
enum { MODE_IIR = 0, MODE_FIR = 1 };
enum { CROSSOVER_HP, CROSSOVER_LP, CROSSOVER_PASS_COUNT };

struct setting {
    const char *option, *name;
    uint8_t command, size;
    uint16_t channel_mask;
};

struct block_location {
    uint8_t block, offset;
};

struct dsp_preset_directory {
    uint32_t slots;
    uint32_t occupied;
    bool availability_known;
    uint8_t active_plus_one;  // Zero means the active-slot query has not supplied a value.
    uint8_t names[PRESET_COUNT][PRESET_NAME_SIZE];
};

struct dsp_capture {
    uint8_t config[FIR_CONFIG_SIZE];
    uint32_t blocks;
    struct dsp_preset_directory presets;
};

struct session {
    int fd;
#ifdef DSP408_ENABLE_USB
    bool usb, mini_link_session, usb_preset_name_echo;
    enum mode usb_preset_mode;
    unsigned usb_preset_slots;
    const char *usb_device;
#endif
    int64_t deadline;
    uint8_t response[MAX_FRAME_SIZE];
    size_t response_received;
    uint8_t pending_meter_length;
    const struct dsp_loan *loan;
    struct dsp_capture *capture;
    const uint8_t *cached_config;
};

struct dynamics {
    unsigned threshold, ratio, attack, release, knee;
};

struct gate {
    unsigned threshold, attack, release, hold;
};

struct input_compressor {
    struct dynamics dynamics;
    unsigned frequency, type;
    uint8_t context;
};

struct peq_band {
    unsigned gain, frequency, q, type;
    bool bypass;
};

struct crossover {
    unsigned frequency, mode;
    uint8_t q_raw;
};

struct preset_store {
    char name[PRESET_NAME_SIZE + 1];
    const char *previous_name;
    int expected_occupancy;
};

struct fir_import {
    uint8_t name[FIR_FILE_NAME_SIZE];
    float coefficients[FIR_IMPORT_TAPS];
};

extern const struct setting settings[SET_FIR_MODE + 1];
extern const char *const channels[CHANNEL_COUNT];
extern const char *const fir_mode_names[2];
extern const char supported_firmware[];
extern const char fir408_v0115p_firmware[];
extern const char dsp408_v0104_firmware[];
extern const char dsp408_v0104p_firmware[];
enum { CLASSIC_INPUT_RECORD_STRIDE = 140,
       V0104_OUTPUT_RATIO_ADDRESS = 654, V0104_OUTPUT_RECORD_STRIDE = 104,
       COMPACT_INPUT_COUNT = 2,
       COMPACT_OUTPUT_RATIO_ADDRESS = 370, COMPACT_OUTPUT_RECORD_STRIDE = 100 };
struct compact_dsp_profile {
    const char *firmware;
    unsigned block_count, final_block_size, output_count, test_tone_offset;
    bool supports_usb_dump;
};
const struct compact_dsp_profile *compact_dsp_profile_for(const char *firmware);
const char *classic_meter_firmware_for(const char *firmware);
const char *mini_firmware_for(const char *firmware);
bool setting_supports_channel(enum mode mode, unsigned channel);
bool crossover_write_channel(unsigned channel);
int run_web_cgi(const char *binary, const char *address, const char *port,
                const char *origin, const char *lock_path, const char *meter_socket,
                const char *usb_device);
int run_local_control(const char *binary, const char *lock_path, const char *meter_socket,
                      int argc, char *argv[]);
int run_dsp_command(int argc, char **argv, const struct dsp_loan *loan, struct dsp_capture *capture,
                    const uint8_t *cached_config);

enum meter_result { METER_OK, METER_BUSY, METER_UNAVAILABLE };
int run_meter_daemon(const char *address, const char *port, const char *lock_path, const char *socket_path,
                     bool synchronize, const char *usb_device);
int lock_meter_priority(const char *lock_path);
int pause_meter_service(const char *socket_path);
enum meter_result read_meter_service(const char *socket_path, char *buffer, size_t capacity, size_t *length);

// DSP session and frame exchange
int connect_session(struct session *session, const struct sockaddr_in *address);
int connect_session_with_timeout(struct session *session, const struct sockaddr_in *address, unsigned timeout_ms);
#ifdef DSP408_ENABLE_USB
bool usb_device_path(const char *device);
int connect_usb_session(struct session *session, const char *device, bool exclusive);
bool identify_mini_link_endpoint(struct session *session, const char *firmware, char identity[SHA256_HEX_SIZE + 1]);
const char *exchange_mini_link_edit(struct session *session, const uint8_t *body, uint8_t size);
#endif
int reset_deadline(struct session *session);
int reset_deadline_with_timeout(struct session *session, unsigned timeout_ms);
int await_dsp_session_ready(struct session *session);
void send_dsp_session_end(struct session *session);
int read_handshake(struct session *session, char name[UINT8_MAX], uint8_t frames[][MAX_FRAME_SIZE]);
const char *query_handshake_frame(struct session *session, uint8_t command, char name[UINT8_MAX],
                                  uint8_t frame[MAX_FRAME_SIZE]);
const char *confirm_dsp_session(struct session *session, bool already_sent);
const char *query_meters(struct session *session, const char *name);
const char *exchange(struct session *session, const uint8_t *body, uint8_t size, uint8_t expected);
const char *discard_pending_responses(struct session *session);
unsigned configuration_block_size(unsigned block, bool v0104);
unsigned compact_configuration_block_size(unsigned block, const struct compact_dsp_profile *compact);
uint32_t field_blocks(unsigned address, unsigned size);
int read_config_blocks(struct session *session, uint32_t blocks, uint8_t *config, bool v0104,
                       const struct compact_dsp_profile *compact);
const char *query_block(struct session *session, uint8_t block);
const char *query_v0104_block(struct session *session, uint8_t block);
const char *query_mini_block(struct session *session, uint8_t block);
const char *query_compact_block(struct session *session, uint8_t block, const struct compact_dsp_profile *compact);
unsigned compact_gain_address(unsigned channel);
unsigned compact_link_address(unsigned channel);
const char *query_compact_links(struct session *session, const struct compact_dsp_profile *compact,
                                unsigned first, unsigned count, uint16_t *links);
bool compact_channel_independent(const uint16_t *links, unsigned count, unsigned index);
bool compact_link_bank_valid(const uint16_t *links, unsigned count);
const char *query_record(struct session *session, unsigned address, uint8_t *record, unsigned size);
const char *query_v0104_record(struct session *session, unsigned address, uint8_t *record, unsigned size);
const char *query_mini_record(struct session *session, unsigned address, uint8_t *record, unsigned size);
const char *query_compact_record(struct session *session, const struct compact_dsp_profile *compact,
                                 unsigned address, uint8_t *record, unsigned size);
int dump_configuration(struct session *session, uint8_t handshake_frames[][MAX_FRAME_SIZE], const char *firmware);
bool write_ack(struct session *session, enum mode mode, unsigned channel, const uint8_t *body);
bool write_ack_sized(struct session *session, enum mode mode, unsigned channel, const uint8_t *body, unsigned size);

// Channel state and monitoring
int read_meters(struct session *session, const char *name, bool clip_only);
int write_meters_json(struct session *session, const char *name, FILE *output, uint8_t enabled_limiters,
                      bool *dynamics_complete);
uint8_t fir408_enabled_limiters(const uint8_t *config);
void decode_name(char *name, const uint8_t *bytes, size_t size);
void print_json_string(const char *value);
int read_channels(struct session *session, const char *name);
#ifdef DSP408_ENABLE_USB
int read_mini_links(struct session *session, const char *name, bool json);
#endif
int read_status(struct session *session, const char *name, bool include_meters);
int read_matrix(struct session *session, const char *name, bool json);
int read_presets(struct session *session, const char *name, bool json);
void record_preset_flags(struct dsp_preset_directory *directory, const uint8_t flags[PRESET_COUNT]);
const char *query_preset_availability(struct session *session, unsigned count);
const char *query_preset_slot(struct session *session, unsigned index, struct dsp_preset_directory *directory);
void write_preset_directory(FILE *out, const char *firmware, const char *active,
                            const struct dsp_preset_directory *directory, bool json);
int read_preset_name(struct session *session, const char *name, unsigned slot, bool json);
int read_preset_label(struct session *session, unsigned slot, char label[PRESET_NAME_SIZE + 1], bool mini);
int read_names(struct session *session, const char *name);
int read_fir_mode(struct session *session, const char *name, unsigned channel, bool json);
int write_name(struct session *session, unsigned channel, const uint8_t target[CHANNEL_NAME_SIZE], bool json);
int write_setting(struct session *session, enum mode mode, unsigned channel, unsigned target, bool json);
int write_compact_scalar(struct session *session, const struct compact_dsp_profile *compact,
                         enum mode mode, unsigned channel, unsigned target, bool json);
int write_matrix(struct session *session, const struct compact_dsp_profile *compact,
                 enum mode mode, unsigned channel, unsigned input, unsigned target);

// Device presets
unsigned preset_slot_count(const char *name);
bool query_active_slot(struct session *session, unsigned *slot, unsigned max_slot);
int read_active_preset_slot(struct session *session, const char *name);
bool parse_preset_store(struct preset_store *store, const char *name, const char *previous_name);
bool preset_name_valid(const char *name);
int recall_preset(struct session *session, unsigned slot, const char *previous_name);
#ifdef DSP408_ENABLE_USB
int recall_usb_preset(struct session *session, const char *firmware, unsigned slot, const char *previous_name);
int store_usb_preset(struct session *session, const char *firmware, unsigned slot, const struct preset_store *store);
#endif
int store_preset(struct session *session, unsigned slot, const struct preset_store *store);

// Filters
double frequency_hz(unsigned raw);
bool parse_setting(enum mode mode, const char *name, const char *input_name, const char *text,
                   unsigned *channel, unsigned *input, unsigned *target);
double peq_q(unsigned raw);
bool parse_frequency(const char *text, unsigned *raw);
bool parse_peq(const char *const args[], unsigned channel, unsigned *band, struct peq_band *band_value);
bool parse_crossover(char *const args[], unsigned *channel, unsigned *pass, struct crossover *target);
bool parse_fir_generator(char *const args[], unsigned *channel, uint8_t record[FIR_RECORD_SIZE]);
int read_peq(struct session *session, const char *name, unsigned channel, bool json);
bool cached_output_independent(const uint8_t *config, unsigned channel);
int read_crossovers(struct session *session, const char *name, bool json);
extern const char link_read_firmware_error[];
extern const char link_edit_firmware_error[], link_edit_conflict_error[], link_edit_tap_error[], link_edit_interrupted_error[];
void print_link_bank(unsigned first, unsigned count, const uint16_t *links);
unsigned channel_link_address(unsigned channel, bool classic_v0104);
const char *query_link_bank(struct session *session, bool classic_v0104,
                            unsigned first, unsigned count, uint16_t *links);
void sha256_hex(const uint8_t *data, size_t length, char digest[SHA256_HEX_SIZE + 1]);
int run_channel_link_edit(struct session *session, const char *firmware, enum mode mode,
                          const char *value, const char *selection);
int read_channel_links(struct session *session, const char *firmware);
int read_fir(struct session *session, const char *name, bool json);
int read_fir_window(struct session *session, unsigned window);
int read_fir_windows(struct session *session, unsigned channel);
int read_fir_file(struct session *session, const char *firmware, unsigned channel, bool include_coefficients);
int finish_fir_json(const float *coefficients, unsigned count);
int query_fir_coefficients(struct session *session, unsigned channel, float coefficients[FIR_IMPORT_TAPS]);
const char *query_fir_record(struct session *session, unsigned output, uint8_t record[FIR_RECORD_SIZE]);
int write_peq(struct session *session, unsigned channel, unsigned band, const struct peq_band *target);
int write_compact_peq(struct session *session, const struct compact_dsp_profile *compact,
                      unsigned channel, unsigned band, const struct peq_band *target);
int write_crossover(struct session *session, unsigned channel, unsigned pass, const struct crossover *target,
                    bool classic_v0104, bool json);
int write_compact_crossover(struct session *session, const struct compact_dsp_profile *compact,
                            unsigned channel, unsigned pass, const struct crossover *target, bool json);
int write_fir_generator(struct session *session, unsigned channel, const uint8_t target[FIR_RECORD_SIZE]);
bool parse_fir_import(struct fir_import *import, const char *name, const char *path, unsigned expected_size);
bool fir_import_supported(unsigned channel);
int run_fir_import(const struct sockaddr_in *address, unsigned channel, const struct fir_import *import);
int write_fir_import(struct session *session, unsigned channel, const struct fir_import *import);

// Gates, compressors and limiters
bool parse_limiter(char *const args[], unsigned *channel, struct dynamics *target);
bool parse_limiter_threshold(const char *text, unsigned *raw);
bool parse_gate(char *const args[], unsigned *channel, struct gate *target);
bool parse_input_compressor(char *const args[], unsigned *channel, struct input_compressor *target);
int read_output_dynamics(struct session *session, const char *name, bool compressor, bool json);
int read_gates(struct session *session, const char *name, bool json);
int read_input_compressors(struct session *session, const char *name, bool json);
int verify_fader_channel(struct session *session, unsigned channel, unsigned address,
                         uint8_t *record, unsigned size);
int write_limiter(struct session *session, unsigned channel, const struct dynamics *target);
int write_gate(struct session *session, unsigned channel, const struct gate *target);
int write_input_compressor(struct session *session, unsigned channel, const struct input_compressor *target);
int write_compact_dynamics(struct session *session, const struct compact_dsp_profile *compact,
                           enum mode mode, unsigned channel, const struct gate *gate,
                           const struct dynamics *dynamics);

// Stored test tone
bool parse_test_tone_source(const char *value, unsigned *source);
int run_test_tone(struct session *session, const char *firmware, const struct compact_dsp_profile *compact,
                  enum mode mode, unsigned value, bool json);

// Shared argument and wire field helpers
unsigned find_channel(const char *name, size_t length);
const char *setting_readback_option(enum mode mode);
struct db_input {
    int hundredths;
    int tail_sign;
};
bool parse_db(const char *text, int minimum, int maximum, struct db_input *db);
bool parse_decimal(const char *text, double *value);
bool parse_gain_raw(const char *text, unsigned *raw);
double gain_db(unsigned raw);
bool parse_integer(const char *text, const char *parameter, unsigned minimum, unsigned maximum, unsigned *target);

static inline unsigned read_u16(const uint8_t *data)
{
    return data[0] | ((unsigned)data[1] << 8);
}

static inline void write_u16(uint8_t *data, unsigned value)
{
    data[0] = (uint8_t)value;
    data[1] = (uint8_t)(value >> 8);
}

static inline bool printable_ascii(uint8_t byte)
{
    return byte >= 0x20 && byte <= 0x7e;
}

#endif
