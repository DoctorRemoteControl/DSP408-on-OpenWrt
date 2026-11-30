#include "dsp408-cache.h"
#include "dsp408-broker.h"

#include <string.h>

// Preset recall on the bench took 6.34 s; the flash store can take about 8 s.
enum { PRESET_ACK_TIMEOUT_MS = 10000 };

bool preset_name_valid(const char *name)
{
    size_t length = strlen(name);
    if (length > PRESET_NAME_SIZE)
        return false;
    for (size_t i = 0; i < length; i++)
        if (!printable_ascii((uint8_t)name[i]))
            return false;
    return true;
}

bool parse_preset_store(struct preset_store *store, const char *name, const char *previous_name)
{
    if (!preset_name_valid(name) || name[strspn(name, " ")] == '\0' || !preset_name_valid(previous_name)) {
        fputs("Preset name must contain 1 to 14 printable ASCII characters. "
              "The previous name may be empty.\n", stderr);
        return false;
    }
    decode_name(store->name, (const uint8_t *)name, strlen(name));
    store->previous_name = previous_name;
    return true;
}

static bool preset_ack(struct session *session, const uint8_t *body, uint8_t size, const char *operation, unsigned *ack_slot)
{
    bool require_name_echo = false;
#ifdef DSP408_ENABLE_USB
    require_name_echo = session->usb_preset_name_echo && body[0] == SET_PRESET_NAME_CMD;
#endif
    const char *error = exchange(session, body, size, WRITE_ACK);
    if (error == NULL && (require_name_echo || session->response[4] != 1)) {
        // These USB firmwares echo the active slot and name. FIR408 LAN can also return a bare ACK.
        const uint8_t *reply = session->response + HEADER_SIZE;
        unsigned max_slot = PRESET_COUNT;
#ifdef DSP408_ENABLE_USB
        if (require_name_echo)
            max_slot = session->usb_preset_slots;
#endif
        if (body[0] != SET_PRESET_NAME_CMD || session->response[4] != 2 + PRESET_NAME_SIZE)
            error = "unexpected ACK length";
        else if (reply[1] > max_slot || memcmp(reply + 2, body + 1, PRESET_NAME_SIZE) != 0)
            error = "preset name or slot mismatch in the ACK";
        else if (ack_slot)
            *ack_slot = reply[1];
    }
    if (error == NULL)
        return true;
    fprintf(stderr, "%s: DSP ACK is missing or invalid (%s). Read the current state again.\n", operation, error);
    return false;
}

static void make_preset_name_request(uint8_t request[1 + PRESET_NAME_SIZE], const struct preset_store *store)
{
    request[0] = SET_PRESET_NAME_CMD;
    memset(request + 1, ' ', PRESET_NAME_SIZE);
    memcpy(request + 1, store->name, strlen(store->name));
}

unsigned preset_slot_count(const char *name)
{
    if (mini_firmware_for(name))
        return MINI_PRESET_COUNT;
    return classic_meter_firmware_for(name) ? V0104_PRESET_COUNT : PRESET_COUNT;
}

bool query_active_slot(struct session *session, unsigned *slot, unsigned max_slot)
{
    const uint8_t body = ACTIVE_PRESET_SLOT_CMD;
    const char *error = exchange(session, &body, 1, body);
    if (error == NULL && session->response[4] != 2)
        error = "unexpected preset slot reply length";
    if (error == NULL && session->response[HEADER_SIZE + 1] > max_slot)
        error = "invalid preset slot number";
    if (error != NULL) {
        fprintf(stderr, "Active preset slot: %s\n", error);
        return false;
    }
    *slot = session->response[HEADER_SIZE + 1];
    if (session->capture && max_slot == PRESET_COUNT)
        session->capture->presets.active_plus_one = (uint8_t)(*slot + 1);
    return true;
}

int read_active_preset_slot(struct session *session, const char *name)
{
    unsigned slot;
    if (!query_active_slot(session, &slot, preset_slot_count(name)))
        return 1;
    printf("{\"firmware\":\"%s\",\"slot\":\"%c%02u\"}\n", name, slot == 0 ? 'F' : 'U', slot);
    return 0;
}

static bool check_active_slot(struct session *session, unsigned slot, unsigned max_slot)
{
    unsigned actual;
    if (!query_active_slot(session, &actual, max_slot))
        return false;
    if (actual != slot) {
        fprintf(stderr, "Active preset slot is %u, expected %u.\n", actual, slot);
        return false;
    }
    return true;
}

static bool preset_record_matches(const uint8_t *a, const uint8_t *b)
{
    // Both NULs and spaces occur in the trailing padding. Preserve interior bytes.
    size_t length = PRESET_NAME_SIZE;
    while (length && (a[length - 1] == 0 || a[length - 1] == ' ') &&
                     (b[length - 1] == 0 || b[length - 1] == ' '))
        length--;
    return memcmp(a, b, length) == 0;
}

static const struct dsp_cache *reviewed_preset(const struct session *session)
{
    return session->loan ? session->loan->reviewed : NULL;
}

// A front-panel recall can change all 32 blocks even if both presets have the same name.
static int check_reviewed_active(struct session *session, const uint8_t *pending_name)
{
    const struct dsp_cache *reviewed = reviewed_preset(session);
    if (!reviewed)
        return 0;
    unsigned first, last;
    uint8_t name[PRESET_NAME_SIZE];
    if (!query_active_slot(session, &first, PRESET_COUNT) ||
        query_record(session, ACTIVE_PRESET_NAME_OFFSET, name, sizeof(name)) ||
        !query_active_slot(session, &last, PRESET_COUNT))
        return 1;
    if (first + 1 != reviewed->presets.active_plus_one || last != first ||
        (memcmp(name, reviewed->config + ACTIVE_PRESET_NAME_OFFSET, sizeof(name)) != 0 &&
         (!pending_name || !preset_record_matches(name, pending_name)))) {
        fputs("The active preset changed. Review the current configuration.\n", stderr);
        return PRESET_CONTEXT_CHANGED;
    }
    return 0;
}

static int check_preset_target(struct session *session, unsigned slot, bool recall)
{
    // The preceding 0x29 refers to this exact slot. Compare the bytes before another query replaces it.
    const struct dsp_cache *reviewed = reviewed_preset(session);
    uint32_t bit = UINT32_C(1) << (slot - 1);
    if (reviewed && (!(reviewed->presets.slots & bit) ||
        memcmp(reviewed->presets.names[slot - 1], session->response + HEADER_SIZE + 2, PRESET_NAME_SIZE) != 0))
        return PRESET_SLOT_CHANGED;
    if (!reviewed && !recall)
        return 0;
    if (query_preset_availability(session, PRESET_COUNT))
        return 1;
    bool occupied = session->response[HEADER_SIZE + slot] == UINT8_MAX;
    if ((recall && !occupied) || (reviewed && (!reviewed->presets.availability_known ||
        occupied != ((reviewed->presets.occupied & bit) != 0)))) {
        fputs("Preset slot availability changed or is unknown. Review the preset list.\n", stderr);
        return PRESET_OCCUPANCY_CHANGED;
    }
    return 0;
}

int recall_preset(struct session *session, unsigned slot, const char *previous_name)
{
    uint8_t expected_raw[PRESET_NAME_SIZE + 1] = "Default Preset";
    char expected[PRESET_NAME_SIZE + 1] = "Default Preset";
    if (slot != 0 && read_preset_label(session, slot, expected, false) != 0)
        return 1;
    if (previous_name && strcmp(expected, previous_name) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, expected);
        return PRESET_SLOT_CHANGED;
    }

    if (slot)
        memcpy(expected_raw, session->response + HEADER_SIZE + 2, PRESET_NAME_SIZE);
    int checked = slot ? check_preset_target(session, slot, true) : 0;
    if (!checked)
        checked = check_reviewed_active(session, NULL);
    if (checked)
        return checked;
    uint8_t body[] = { RECALL_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0 ||
        !preset_ack(session, body, sizeof(body), "Recall preset", NULL) || reset_deadline(session) != 0 ||
        !check_active_slot(session, slot, PRESET_COUNT))
        return 1;

    uint8_t config[FIR_CONFIG_SIZE];
    for (unsigned block = 0; block < FIR_BLOCK_COUNT; block++) {
        const char *error = query_block(session, (uint8_t)block);
        if (error != NULL) {
            fprintf(stderr, "Preset recalled. The readback of block 0x%02X failed: %s\n", block, error);
            return 1;
        }
        const uint8_t *data = session->response + HEADER_SIZE + 2;
        if (!session->capture)
            memcpy(config + block * BLOCK_DATA_SIZE, data, configuration_block_size(block, false));
    }
    const uint8_t *dump = session->capture ? session->capture->config : config;
    if (!preset_record_matches(dump + ACTIVE_PRESET_NAME_OFFSET, expected_raw)) {
        fputs("Recall preset: the active name differs from the selected preset.\n", stderr);
        return 1;
    }
    if (!dsp_configuration_valid(dump)) {
        fputs("Preset recalled. The readback contains invalid channel settings.\n", stderr);
        return 1;
    }

    uint8_t final_name[PRESET_NAME_SIZE];
    if (query_record(session, ACTIVE_PRESET_NAME_OFFSET, final_name, sizeof(final_name)) ||
        !preset_record_matches(final_name, expected_raw) || !check_active_slot(session, slot, PRESET_COUNT)) {
        fputs("Recall preset: the active preset could not be confirmed after the dump.\n", stderr);
        return 1;
    }

    printf("Preset %c%02u: DSP ACK received, active slot, name, and %u blocks read back.\n",
           slot == 0 ? 'F' : 'U', slot, FIR_BLOCK_COUNT);
    return 0;
}

#ifdef DSP408_ENABLE_USB
int recall_usb_preset(struct session *session, const char *firmware, unsigned slot, const char *previous_name)
{
    bool mini = mini_firmware_for(firmware) != NULL;
    const struct compact_dsp_profile *compact = compact_dsp_profile_for(firmware);
    unsigned count = session->usb_preset_slots;
    bool fir = count == PRESET_COUNT;
    uint8_t expected[PRESET_NAME_SIZE + 1] = "Default Preset";
    if (slot != 0) {
        const char *error = query_preset_availability(session, count);
        if (error != NULL) {
            fprintf(stderr, "Recall preset: %s.\n", error);
            return 1;
        }
        // An empty slot ACKs a recall and reports the requested slot with factory settings loaded.
        if (session->response[HEADER_SIZE + slot] != UINT8_MAX) {
            fprintf(stderr, "Preset U%02u is not occupied. Reload the preset list.\n", slot);
            return PRESET_SLOT_CHANGED;
        }
        char label[PRESET_NAME_SIZE + 1];
        if (read_preset_label(session, slot, label, mini) != 0)
            return 1;
        if (previous_name && strcmp(label, previous_name) != 0) {
            fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, label);
            return PRESET_SLOT_CHANGED;
        }
        memcpy(expected, session->response + HEADER_SIZE + 2, PRESET_NAME_SIZE);
    }

    uint8_t body[] = { RECALL_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0)
        return 1;
    const char *error = discard_pending_responses(session);
    if (error != NULL) {
        fprintf(stderr, "Recall preset: could not drain pending USB replies (%s).\n", error);
        return 1;
    }
    if (!preset_ack(session, body, sizeof(body), "Recall preset", NULL) || reset_deadline(session) != 0)
        return 1;

    unsigned blocks = mini ? MINI_BLOCK_COUNT : compact ? compact->block_count : fir ? FIR_BLOCK_COUNT : V0104_BLOCK_COUNT;
    for (unsigned block = 0; block < blocks; block++) {
        if (mini)
            error = query_mini_block(session, (uint8_t)block);
        else if (compact)
            error = query_compact_block(session, (uint8_t)block, compact);
        else if (fir)
            error = query_block(session, (uint8_t)block);
        else
            error = query_v0104_block(session, (uint8_t)block);
        if (error != NULL) {
            fprintf(stderr, "Recall preset: readback of block 0x%02X failed (%s).\n", block, error);
            return 1;
        }
        const uint8_t *data = session->response + HEADER_SIZE + 2;
        if (block == 0) {
            const uint8_t *active = data + ACTIVE_PRESET_NAME_OFFSET;
            bool matches = mini ? memcmp(active, expected, PRESET_NAME_SIZE) == 0 : preset_record_matches(active, expected);
            if (!matches) {
                fputs("Recall preset: active name does not match the requested preset.\n", stderr);
                return 1;
            }
        }
    }
    if (!check_active_slot(session, slot, count))
        return 1;

    error = discard_pending_responses(session);
    if (error == NULL)
        error = confirm_dsp_session(session, false);
    if (error != NULL) {
        fprintf(stderr, "Recall preset: USB session confirmation failed (%s).\n", error);
        return 1;
    }
    printf("Preset %c%02u: DSP ACK received, active slot, name, and %u blocks read back.\n",
           slot == 0 ? 'F' : 'U', slot, blocks);
    return 0;
}

static bool read_usb_preset_target(struct session *session, unsigned slot, bool mini, bool *occupied,
                                   char label[PRESET_NAME_SIZE + 1], uint8_t raw[PRESET_NAME_SIZE])
{
    const char *error = query_preset_availability(session, session->usb_preset_slots);
    if (error != NULL) {
        fprintf(stderr, "Preset U%02u: %s.\n", slot, error);
        return false;
    }
    *occupied = session->response[HEADER_SIZE + slot] == UINT8_MAX;
    if (read_preset_label(session, slot, label, mini) != 0)
        return false;
    memcpy(raw, session->response + HEADER_SIZE + 2, PRESET_NAME_SIZE);
    return true;
}

int store_usb_preset(struct session *session, const char *firmware, unsigned slot, const struct preset_store *store)
{
    bool mini = mini_firmware_for(firmware) != NULL;
    unsigned count = session->usb_preset_slots;
    bool occupied, current_occupied;
    char label[PRESET_NAME_SIZE + 1];
    uint8_t previous[PRESET_NAME_SIZE], current[PRESET_NAME_SIZE], live[PRESET_NAME_SIZE];
    unsigned active_slot, ack_slot = count + 1;
    uint8_t name[1 + PRESET_NAME_SIZE];
    make_preset_name_request(name, store);

    if (!read_usb_preset_target(session, slot, mini, &occupied, label, previous))
        return 1;
    if (strcmp(label, store->previous_name) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, label);
        return PRESET_SLOT_CHANGED;
    }
    if (store->expected_occupancy >= 0 && occupied != (bool)store->expected_occupancy) {
        fprintf(stderr, "Preset U%02u availability changed. Reload the preset list.\n", slot);
        return PRESET_OCCUPANCY_CHANGED;
    }
    if (!query_active_slot(session, &active_slot, count) || discard_pending_responses(session) ||
        !preset_ack(session, name, sizeof(name), "Name preset", &ack_slot))
        return 1;
    if (ack_slot <= count && ack_slot != active_slot) {
        fprintf(stderr, "Name preset: active slot changed from %u to %u. Read the current state again.\n",
                active_slot, ack_slot);
        return 1;
    }

    // Naming only changes the working image. Recheck the destination before writing to flash.
    if (!read_usb_preset_target(session, slot, mini, &current_occupied, label, current))
        return 1;
    if (current_occupied != occupied || memcmp(previous, current, sizeof(previous)) != 0 ||
        query_record(session, ACTIVE_PRESET_NAME_OFFSET, live, sizeof(live)) ||
        !preset_record_matches(live, name + 1) || !check_active_slot(session, active_slot, count)) {
        fputs("Store preset: the destination or active preset changed after naming. Read the current state again.\n", stderr);
        return 1;
    }

    uint8_t body[] = { STORE_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0 || discard_pending_responses(session) ||
        !preset_ack(session, body, sizeof(body), "Store preset", NULL) || reset_deadline(session) != 0)
        return 1;

    const char *error = discard_pending_responses(session);
    if (!error)
        error = confirm_dsp_session(session, false);
    if (error) {
        fprintf(stderr, "Preset U%02u: session confirmation failed (%s).\n", slot, error);
        return 1;
    }
    if (!read_usb_preset_target(session, slot, mini, &current_occupied, label, current) || !current_occupied ||
        !preset_record_matches(current, name + 1) ||
        query_record(session, ACTIVE_PRESET_NAME_OFFSET, live, sizeof(live)) ||
        !preset_record_matches(live, name + 1) || !check_active_slot(session, slot, count)) {
        fprintf(stderr, "Preset U%02u: could not verify the stored directory entry and active preset.\n", slot);
        return 1;
    }
    printf("Preset U%02u stored and directory entry verified by readback.\n", slot);
    return 0;
}
#endif

int store_preset(struct session *session, unsigned slot, const struct preset_store *store)
{
    char saved[PRESET_NAME_SIZE + 1];
    uint8_t previous[PRESET_NAME_SIZE];
    if (read_preset_label(session, slot, saved, false) != 0)
        return 1;
    if (strcmp(saved, store->previous_name) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, saved);
        return PRESET_SLOT_CHANGED;
    }

    memcpy(previous, session->response + HEADER_SIZE + 2, sizeof(previous));
    int checked = check_preset_target(session, slot, false);
    if (!checked)
        checked = check_reviewed_active(session, NULL);
    if (checked)
        return checked;

    unsigned ack_slot = PRESET_COUNT + 1;
    uint8_t name[1 + PRESET_NAME_SIZE];
    make_preset_name_request(name, store);
    if (!preset_ack(session, name, sizeof(name), "Name preset", &ack_slot))
        return 1;

    // A correlated directory reply separates the two writes' identical ACKs.
    if (read_preset_label(session, slot, saved, false) != 0)
        return 1;
    if (memcmp(previous, session->response + HEADER_SIZE + 2, sizeof(previous)) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Read the current state and preset list again.\n", slot, saved);
        return 1;
    }

    if (check_preset_target(session, slot, false) || check_reviewed_active(session, name + 1))
        return 1;  // Naming may already have changed the device.
    if (ack_slot <= PRESET_COUNT) {
        const struct dsp_cache *reviewed = reviewed_preset(session);
        if (reviewed ? ack_slot + 1 != reviewed->presets.active_plus_one :
                       !check_active_slot(session, ack_slot, PRESET_COUNT))
            return 1;
    }
    uint8_t body[] = { STORE_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0 ||
        !preset_ack(session, body, sizeof(body), "Store preset", NULL) || reset_deadline(session) != 0)
        return 1;

    // The editor follows the flash ACK with 0x12. Discard any duplicate store ACK first.
    const char *error = discard_pending_responses(session);
    if (error == NULL)
        error = confirm_dsp_session(session, false);
    if (error != NULL) {
        fprintf(stderr, "Preset U%02u: session confirmation failed (%s).\n", slot, error);
        return 1;
    }
    error = query_preset_availability(session, PRESET_COUNT);
    if (error != NULL) {
        fprintf(stderr, "Preset U%02u: %s.\n", slot, error);
        return 1;
    }
    if (session->response[HEADER_SIZE + slot] != UINT8_MAX) {
        fprintf(stderr, "Preset U%02u: DSP did not report an occupied slot after saving.\n", slot);
        return 1;
    }
    if (read_preset_label(session, slot, saved, false) != 0)
        return 1;
    bool stored_name_matches = preset_record_matches(session->response + HEADER_SIZE + 2, name + 1);
    uint8_t active[PRESET_NAME_SIZE];
    if (query_record(session, ACTIVE_PRESET_NAME_OFFSET, active, sizeof(active)) ||
        !stored_name_matches || !preset_record_matches(active, name + 1)) {
        fprintf(stderr, "Preset U%02u: could not confirm the stored and active names.\n", slot);
        return 1;
    }
    if (!check_active_slot(session, slot, PRESET_COUNT))
        return 1;

    printf("Preset U%02u stored and directory entry verified by readback.\n", slot);
    return 0;
}
