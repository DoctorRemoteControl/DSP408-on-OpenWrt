#define _POSIX_C_SOURCE 200809L

#include "dsp408.h"

#include <arpa/inet.h>
#include <string.h>
#include <sys/socket.h>

enum {
    LINK_EDIT_MS = 22000, FIR_LINK_TAP_LIMIT = 4096,
    LINK_PLAN_LENGTH = 10 + 2 * CHANNEL_COUNT + 2 * SHA256_HEX_SIZE,
};

const char link_edit_firmware_error[] = "Link edits require a confirmed DSP204, DSP206, DSP408 or FIR408 LAN profile.";
const char link_edit_conflict_error[] = "Channel links, settings or the active preset do not match the plan.";
const char link_edit_tap_error[] = "The proposed groups exceed 4096 FIR taps.";
const char link_edit_interrupted_error[] = "Link edit needs readback. Apply the same saved plan to continue.";

struct link_layout {
    const struct compact_dsp_profile *compact;
    bool fir, mini;
    unsigned inputs, outputs, blocks, last_block, max_slot;
};

struct link_plan {
    bool create;
    uint16_t selected;
    unsigned slot, count;
    uint16_t before[CHANNEL_COUNT];
    unsigned members[OUTPUT_COUNT];
    uint8_t rows[OUTPUT_COUNT];
    char before_hash[SHA256_HEX_SIZE + 1];
    char recovery_hash[SHA256_HEX_SIZE + 1];
};

struct link_snapshot {
    unsigned slot;
    uint16_t masks[CHANNEL_COUNT];
    uint8_t configuration[FIR_CONFIG_SIZE];
};

static unsigned bank_start(unsigned channel)
{
    return channel < OUT_1 ? IN_A : OUT_1;
}

static unsigned bank_bit(unsigned channel)
{
    return 1u << (channel - bank_start(channel));
}

static unsigned selector(const struct link_layout *layout, unsigned channel)
{
    return channel < OUT_1 ? channel : layout->inputs + channel - OUT_1;
}

static unsigned link_address(const struct link_layout *layout, unsigned channel)
{
    if (layout->mini)
        return channel < OUT_1 ? 38 + MINI_INPUT_STRIDE * channel : 184 + MINI_OUTPUT_STRIDE * (channel - OUT_1);
    return layout->compact ? compact_link_address(channel) : channel_link_address(channel, !layout->fir);
}

static unsigned bank_count(const struct link_layout *layout, unsigned first)
{
    return first == IN_A ? layout->inputs : layout->outputs;
}

static bool physical_channel(const struct link_layout *layout, unsigned channel)
{
    unsigned first = bank_start(channel);
    return channel - first < bank_count(layout, first);
}

static int report(int result, const char *message)
{
    fprintf(stderr, "%s\n", message);
    return result;
}

static bool parse_selection(const char *selection, uint16_t *selected)
{
    *selected = 0;
    for (;;) {
        size_t length = strcspn(selection, "+");
        unsigned channel = find_channel(selection, length);
        if (channel >= CHANNEL_COUNT || (*selected & (1u << channel)))
            return false;
        *selected |= 1u << channel;
        if (selection[length] == '\0')
            return true;
        selection += length + 1;
    }
}

static unsigned read_hex(const char *digits, unsigned count)
{
    unsigned result = 0;
    while (count--) {
        unsigned digit = (unsigned char)*digits++;
        if (digit >= '0' && digit <= '9')
            digit -= '0';
        else
            digit = digit - 'a' + 10;
        result = (result << 4) | digit;
    }
    return result;
}

static bool decode_plan(const char *token, struct link_plan *plan)
{
    if (strlen(token) != LINK_PLAN_LENGTH || memcmp(token, "v1-", 3) ||
        (token[3] != 'c' && token[3] != 'd') || token[4] != '-' ||
        strspn(token + 5, "0123456789abcdef") != LINK_PLAN_LENGTH - 5)
        return false;

    plan->create = token[3] == 'c';
    plan->selected = (uint16_t)read_hex(token + 5, 3);
    plan->slot = read_hex(token + 8, 2);
    const char *masks = token + 10;
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++)
        plan->before[channel] = (uint16_t)read_hex(masks + 2 * channel, 2);
    const char *hashes = masks + 2 * CHANNEL_COUNT;
    memcpy(plan->before_hash, hashes, SHA256_HEX_SIZE);
    memcpy(plan->recovery_hash, hashes + SHA256_HEX_SIZE, SHA256_HEX_SIZE);
    return true;
}

static bool set_plan_rows(struct link_plan *plan, const struct link_layout *layout)
{
    if (!plan->selected || !compact_link_bank_valid(plan->before, layout->inputs) ||
        !compact_link_bank_valid(plan->before + OUT_1, layout->outputs))
        return false;

    unsigned lowest = 0;
    while (!(plan->selected & (1u << lowest)))
        lowest++;
    unsigned first = bank_start(lowest);
    unsigned count = bank_count(layout, first);
    if (plan->selected & ~(((1u << count) - 1u) << first))
        return false;

    unsigned group = plan->selected >> first;
    if (!plan->create) {
        if (group != bank_bit(lowest))
            return false;
        unsigned owner = first;
        while (!(plan->before[owner] & group))
            owner++;
        group = plan->before[owner];
    }
    for (unsigned channel = first; channel < first + count; channel++) {
        unsigned bit = bank_bit(channel);
        if (!(group & bit))
            continue;
        if (plan->create && plan->before[channel] != bit)
            return false;
        plan->rows[plan->count] = plan->create ? (plan->count == 0 ? group : 0) : bit;
        plan->members[plan->count++] = channel;
    }
    return plan->count >= 2;
}

static bool read_snapshot(struct session *session, const struct link_layout *layout, struct link_snapshot *snapshot)
{
    if (!query_active_slot(session, &snapshot->slot, layout->max_slot))
        return false;
    for (unsigned block = 0; block < layout->blocks; block++) {
        const char *error;
        if (layout->mini)
            error = query_mini_block(session, (uint8_t)block);
        else if (layout->compact)
            error = query_compact_block(session, (uint8_t)block, layout->compact);
        else
            error = layout->fir ? query_block(session, (uint8_t)block) : query_v0104_block(session, (uint8_t)block);
        if (error) {
            fprintf(stderr, "Channel links: configuration block %u: %s\n", block, error);
            return false;
        }
        unsigned length = block + 1 == layout->blocks ? layout->last_block : BLOCK_DATA_SIZE;
        memcpy(snapshot->configuration + BLOCK_DATA_SIZE * block, session->response + HEADER_SIZE + 2, length);
    }
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        snapshot->masks[channel] = physical_channel(layout, channel) ?
            read_u16(snapshot->configuration + link_address(layout, channel)) : 0;
    }
    unsigned slot;
    return query_active_slot(session, &slot, layout->max_slot) && slot == snapshot->slot;
}

static const char *query_mini_masks(struct session *session, const struct link_layout *layout,
                                    unsigned first, uint16_t *actual)
{
    for (unsigned channel = first; channel < first + MINI_OUTPUT_COUNT; channel++) {
        uint8_t raw[2];
        const char *error = query_mini_record(session, link_address(layout, channel), raw, sizeof(raw));
        if (error)
            return error;
        actual[channel] = read_u16(raw);
    }
    return NULL;
}

static bool compare_live_masks(struct session *session, const struct link_layout *layout,
                               const uint16_t expected[CHANNEL_COUNT])
{
    uint16_t actual[CHANNEL_COUNT] = {0};
    for (unsigned first = IN_A; first <= OUT_1; first += OUT_1) {
        unsigned count = bank_count(layout, first);
        const char *error;
        if (layout->mini)
            error = query_mini_masks(session, layout, first, actual);
        else if (layout->compact)
            error = query_compact_links(session, layout->compact, first, count, actual + first);
        else
            error = query_link_bank(session, !layout->fir, first, count, actual + first);
        if (error) {
            fprintf(stderr, "Channel links: readback failed (%s).\n", error);
            return false;
        }
    }
    return memcmp(expected, actual, sizeof(actual)) == 0;
}

static void clear_copy_fields(const struct link_layout *layout, uint8_t *bytes, unsigned size, unsigned channel)
{
    unsigned at = link_address(layout, channel);
    bool input = channel < OUT_1;
    unsigned bit = bank_bit(channel);
    if (layout->mini) {
        // Names and routing stay local on Mini and Mini Pro.
        unsigned length = input ? 14 : 62;
        memset(bytes + at - length, 0, length);
        unsigned mute = input ? 408 : 410;
        write_u16(bytes + mute, read_u16(bytes + mute) & ~bit);
        if (!input) {
            memset(bytes + 412 + 2 * (channel - OUT_1), 0, 2);
            write_u16(bytes + 428, read_u16(bytes + 428) & ~bit);
        }
        return;
    }

    unsigned length = input ? (layout->fir ? 128 : 130) : layout->fir ? 88 : 84;
    memset(bytes + at - length, 0, length);
    if (layout->fir)
        memset(bytes + FIR_NAME_TABLE_OFFSET + FIR_FILE_NAME_SIZE * channel, 0, FIR_FILE_NAME_SIZE);
    unsigned global = link_address(layout, OUT_1 + layout->outputs - 1) + 2;
    unsigned mute = global + (input ? 0 : 2);
    write_u16(bytes + mute, read_u16(bytes + mute) & ~bit);
    unsigned bypass = global + 4 + 2 * selector(layout, channel);
    memset(bytes + bypass, 0, 2);
    if (!layout->fir) {
        unsigned global_peq = size - (input ? 6 : 4);
        write_u16(bytes + global_peq, read_u16(bytes + global_peq) & ~bit);
        if (input)
            write_u16(bytes + global_peq + 4, read_u16(bytes + global_peq + 4) & ~bit);
    }
}

static void hash_snapshot(const struct link_layout *layout, const uint8_t *configuration,
                          const char *endpoint, const char *firmware, const struct link_plan *plan,
                          bool recovering, char hash[SHA256_HEX_SIZE + 1])
{
    uint8_t data[FIR_CONFIG_SIZE + 160];
    // Bind the digest to the selected operation, endpoint, firmware, and exact preset selector.
    int prefix = snprintf((char *)data, sizeof(data), "link-v1/%s/%s/%u/%c/%03x/",
                          endpoint, firmware, plan->slot, plan->create ? 'c' : 'd', (unsigned)plan->selected);
    size_t size = (layout->blocks - 1) * BLOCK_DATA_SIZE + layout->last_block;
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++)
        prefix += snprintf((char *)data + prefix, sizeof(data) - (size_t)prefix, "%02x", (unsigned)plan->before[channel]);
    uint8_t *bytes = data + prefix;
    memcpy(bytes, configuration, size);
    if (recovering) {
        for (unsigned row = 0; row < plan->count; row++) {
            unsigned channel = plan->members[row];
            unsigned at = link_address(layout, channel);
            memset(bytes + at, 0, 2);
            // The leader and every field outside the firmware's copy targets stay bound.
            if (plan->create && row > 0)
                clear_copy_fields(layout, bytes, (unsigned)size, channel);
        }
    }
    sha256_hex(data, (size_t)prefix + size, hash);
}

static int observed_progress(const struct link_plan *plan, const uint16_t masks[CHANNEL_COUNT],
                             uint16_t expected[CHANNEL_COUNT])
{
    memcpy(expected, plan->before, sizeof(plan->before));
    for (unsigned step = 0; step <= plan->count; step++) {
        if (memcmp(masks, expected, sizeof(plan->before)) == 0)
            return (int)step;
        if (step < plan->count)
            expected[plan->members[step]] = plan->rows[step];
    }
    return -1;
}

static unsigned fir_taps(unsigned channel, const uint8_t *configuration)
{
    if (channel < OUT_1) {
        unsigned at = 142 + INPUT_RECORD_STRIDE * channel;
        return read_u16(configuration + at + 2) == 0 ? read_u16(configuration + at) : 0;
    }
    unsigned record = 568 + FIR_OUTPUT_RECORD_STRIDE * (channel - OUT_1);
    unsigned type = configuration[record + 28];
    if (read_u16(configuration + record + 18) == 0 || type == 0)
        return 0;
    unsigned taps = read_u16(configuration + record + 34);
    return type == FIR_EXTERNAL ? taps : FIR_TAPS_MIN + FIR_TAPS_STEP * taps;
}

static unsigned requested_fir_taps(const struct link_plan *plan, const uint8_t *configuration)
{
    uint16_t target[CHANNEL_COUNT];
    memcpy(target, plan->before, sizeof(target));
    for (unsigned row = 0; row < plan->count; row++)
        target[plan->members[row]] = plan->rows[row];

    unsigned total = 0;
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++) {
        for (unsigned members = target[channel]; members != 0; members &= members - 1)
            total += fir_taps(channel, configuration);
    }
    return total;
}

static void print_members(const struct link_plan *plan)
{
    putchar('[');
    for (unsigned row = 0; row < plan->count; row++)
        printf("%s\"%s\"", row == 0 ? "" : ",", channels[plan->members[row]]);
    putchar(']');
}

static int preview_edit(const struct link_layout *layout, const struct link_snapshot *snapshot,
                        const char *endpoint, const char *binding, const char *firmware, struct link_plan *plan)
{
    plan->slot = snapshot->slot;
    memcpy(plan->before, snapshot->masks, sizeof(plan->before));
    if (!set_plan_rows(plan, layout))
        return report(LINK_EDIT_CONFLICT, "Choose independent channels from one bank to create a group or one linked member to dissolve it.");

    unsigned taps = layout->fir ? requested_fir_taps(plan, snapshot->configuration) : 0;
    if (taps > FIR_LINK_TAP_LIMIT)
        return report(LINK_EDIT_TAP_LIMIT, link_edit_tap_error);

    hash_snapshot(layout, snapshot->configuration, binding, firmware, plan, false, plan->before_hash);
    hash_snapshot(layout, snapshot->configuration, binding, firmware, plan, true, plan->recovery_hash);
    printf("{\"firmware\":\"%s\",\"endpoint\":\"%s\",\"active_slot\":%u,\"operation\":\"%s\",\"members\":",
           firmware, endpoint, plan->slot, plan->create ? "create" : "dissolve");
    print_members(plan);
    if (layout->fir)
        printf(",\"fir_taps\":%u", taps);
    printf(",\"plan\":\"v1-%c-%03x%02x", plan->create ? 'c' : 'd', (unsigned)plan->selected, plan->slot);
    for (unsigned channel = 0; channel < CHANNEL_COUNT; channel++)
        printf("%02x", (unsigned)plan->before[channel]);
    printf("%s%s\"}\n", plan->before_hash, plan->recovery_hash);
    return 0;
}

static bool compare_hash(const struct link_layout *layout, const struct link_snapshot *snapshot,
                         const char *endpoint, const char *firmware, const struct link_plan *plan, bool recovering)
{
    if (snapshot->slot != plan->slot)
        return false;
    char hash[SHA256_HEX_SIZE + 1];
    hash_snapshot(layout, snapshot->configuration, endpoint, firmware, plan, recovering, hash);
    return strcmp(hash, recovering ? plan->recovery_hash : plan->before_hash) == 0;
}

static const char *acknowledged_link_command(struct session *session, const struct link_layout *layout,
                                             const uint8_t *body, uint8_t size)
{
    const char *error = discard_pending_responses(session);
    if (!error) {
#ifdef DSP408_ENABLE_USB
        if (layout->mini)
            error = exchange_mini_link_edit(session, body, size);
        else
#else
        (void)layout;
#endif
            error = exchange(session, body, size, WRITE_ACK);
    }
    if (!error && session->response[4] != 1)
        error = "unexpected ACK length";
    return error;
}

static int apply_edit(struct session *session, const struct link_layout *layout, struct link_snapshot *snapshot,
                      const char *endpoint, const char *firmware, const struct link_plan *plan)
{
    uint16_t expected[CHANNEL_COUNT];
    int step = observed_progress(plan, snapshot->masks, expected);
    if (step < 0 || !compare_hash(layout, snapshot, endpoint, firmware, plan, step != 0) ||
        (step == 0 && !compare_hash(layout, snapshot, endpoint, firmware, plan, true)))
        return report(LINK_EDIT_CONFLICT, link_edit_conflict_error);
    if (layout->fir && requested_fir_taps(plan, snapshot->configuration) > FIR_LINK_TAP_LIMIT)
        return report(LINK_EDIT_TAP_LIMIT, link_edit_tap_error);

    for (unsigned row = (unsigned)step; row < plan->count; row++) {
        unsigned channel = plan->members[row];
        unsigned slot;
        if (!query_active_slot(session, &slot, layout->max_slot) || slot != plan->slot)
            return report(LINK_EDIT_INTERRUPTED, link_edit_interrupted_error);
        const uint8_t body[] = {WRITE_LINK_ROW, (uint8_t)selector(layout, channel), plan->rows[row]};
        const char *error = acknowledged_link_command(session, layout, body, sizeof(body));
        if (error) {
            fprintf(stderr, "Channel links: %s ACK failed (%s).\n", channels[channel], error);
            return report(LINK_EDIT_INTERRUPTED, link_edit_interrupted_error);
        }
        expected[channel] = plan->rows[row];
        if (!compare_live_masks(session, layout, expected))
            return report(LINK_EDIT_INTERRUPTED, link_edit_interrupted_error);
    }

    unsigned slot;
    const uint8_t finish = SESSION_CONFIRM;
    if (!query_active_slot(session, &slot, layout->max_slot) || slot != plan->slot ||
        acknowledged_link_command(session, layout, &finish, 1) ||
        !read_snapshot(session, layout, snapshot) || memcmp(snapshot->masks, expected, sizeof(expected)) ||
        !compare_hash(layout, snapshot, endpoint, firmware, plan, true))
        return report(LINK_EDIT_INTERRUPTED, link_edit_interrupted_error);

    printf("{\"ok\":true,\"firmware\":\"%s\",\"operation\":\"%s\",\"members\":",
           firmware, plan->create ? "create" : "dissolve");
    print_members(plan);
    puts("}");
    return 0;
}

int run_channel_link_edit(struct session *session, const char *firmware, enum mode mode,
                          const char *value, const char *selection)
{
    bool usb = false;
#ifdef DSP408_ENABLE_USB
    usb = session->usb;
#endif
    bool mini = usb && mini_firmware_for(firmware);
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(firmware);
    bool fir = strcmp(firmware, fir408_v0115p_firmware) == 0;
    bool classic = strcmp(firmware, dsp408_v0104_firmware) == 0 || strcmp(firmware, dsp408_v0104p_firmware) == 0;
    if (usb && !mini)
        return report(LINK_EDIT_UNSUPPORTED, "USB link edits require 4x4MINI V010 or 4x4MINIPRO V010.");
    if ((!mini && !compact && !fir && !classic) || session->loan || session->cached_config)
        return report(LINK_EDIT_UNSUPPORTED, link_edit_firmware_error);
    struct link_layout layout = {
        .compact = compact, .fir = fir, .mini = mini, .inputs = compact ? COMPACT_INPUT_COUNT : OUT_1,
        .outputs = mini ? MINI_OUTPUT_COUNT : compact ? compact->output_count : OUTPUT_COUNT,
        .blocks = mini ? MINI_BLOCK_COUNT : compact ? compact->block_count : fir ? FIR_BLOCK_COUNT : V0104_BLOCK_COUNT,
        .last_block = mini ? MINI_LAST_BLOCK_SIZE : compact ? compact->final_block_size :
                      fir ? FIR_LAST_BLOCK_SIZE : V0104_LAST_BLOCK_SIZE,
        .max_slot = mini ? MINI_PRESET_COUNT : fir ? PRESET_COUNT : V0104_PRESET_COUNT,
    };

    char endpoint[32];
    const char *binding = endpoint;
#ifdef DSP408_ENABLE_USB
    char usb_identity[SHA256_HEX_SIZE + 1];
    if (mini) {
        if (!identify_mini_link_endpoint(session, firmware, usb_identity))
            return report(1, "Could not exclusively identify the selected USB DSP interface.");
        snprintf(endpoint, sizeof(endpoint), "%s", session->usb_device);
        binding = usb_identity;
    } else
#endif
    {
        struct sockaddr_in peer;
        socklen_t peer_size = sizeof(peer);
        char ip[INET_ADDRSTRLEN];
        if (getpeername(session->fd, (struct sockaddr *)&peer, &peer_size) != 0 || peer.sin_family != AF_INET ||
            !inet_ntop(AF_INET, &peer.sin_addr, ip, sizeof(ip)))
            return report(1, "Could not verify the DSP LAN endpoint.");
        snprintf(endpoint, sizeof(endpoint), "%s:%u", ip, (unsigned)ntohs(peer.sin_port));
    }

    struct link_plan plan = {0};
    if (mode == LINK_EDIT_PREVIEW) {
        plan.create = strcmp(value, "create") == 0;
        if ((!plan.create && strcmp(value, "dissolve") != 0) || !parse_selection(selection, &plan.selected))
            return report(2, "A link edit needs create or dissolve and distinct physical channels.");
    } else if (mode == LINK_EDIT_APPLY &&
               (!decode_plan(value, &plan) || plan.slot > layout.max_slot || !set_plan_rows(&plan, &layout))) {
        return report(2, "Invalid saved link plan.");
    }

    struct link_snapshot snapshot;
    if (reset_deadline_with_timeout(session, mode == LINK_EDIT_APPLY ? LINK_EDIT_MS : TIMEOUT_MS) != 0 ||
        !read_snapshot(session, &layout, &snapshot))
        return report(1, "Could not read the DSP channel links and active preset.");
    if (mode == LINK_EDIT_CAPABILITIES) {
        printf("{\"firmware\":\"%s\",\"endpoint\":\"%s\",\"active_slot\":%u,\"inputs\":[",
               firmware, endpoint, snapshot.slot);
        print_link_bank(IN_A, layout.inputs, snapshot.masks);
        fputs("],\"outputs\":[", stdout);
        print_link_bank(OUT_1, layout.outputs, snapshot.masks + OUT_1);
        puts("]}");
        return 0;
    }
    if (mode == LINK_EDIT_PREVIEW)
        return preview_edit(&layout, &snapshot, endpoint, binding, firmware, &plan);
    return apply_edit(session, &layout, &snapshot, binding, firmware, &plan);
}
