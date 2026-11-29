#include "dsp408-cache.h"

#include <string.h>
#include <strings.h>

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

static bool preset_ack(struct session *session, const uint8_t *body, uint8_t size, const char *operation)
{
    const char *error = exchange(session, body, size, WRITE_ACK);
    if (error == NULL && session->response[4] != 1) {
        // FIR408 V0113P can acknowledge 0x26 with the active slot and the padded name.
        const uint8_t *reply = session->response + HEADER_SIZE;
        if (body[0] != SET_PRESET_NAME_CMD || session->response[4] != 2 + PRESET_NAME_SIZE)
            error = "unexpected ACK length";
        else if (reply[1] > PRESET_COUNT || memcmp(reply + 2, body + 1, PRESET_NAME_SIZE) != 0)
            error = "preset name or slot mismatch in the ACK";
    }
    if (error == NULL)
        return true;
    fprintf(stderr, "%s: DSP ACK is missing or invalid (%s). Read the current state again.\n", operation, error);
    return false;
}

unsigned preset_slot_count(const char *name)
{
    if (mini_firmware_for(name))
        return MINI_PRESET_COUNT;
    return strcasecmp(name, dsp408_v0104_firmware) == 0 ? V0104_PRESET_COUNT : PRESET_COUNT;
}

static bool query_active_slot(struct session *session, unsigned *slot, unsigned max_slot)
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

int recall_preset(struct session *session, unsigned slot, const char *previous_name)
{
    char expected[PRESET_NAME_SIZE + 1] = "Default Preset";
    char active[PRESET_NAME_SIZE + 1];
    if (slot != 0 && read_preset_label(session, slot, expected, false) != 0)
        return 1;
    if (previous_name && strcmp(expected, previous_name) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, expected);
        return PRESET_SLOT_CHANGED;
    }

    uint8_t body[] = { RECALL_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0 ||
        !preset_ack(session, body, sizeof(body), "Recall preset") || reset_deadline(session) != 0 ||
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
        if (block == 0)
            decode_name(active, data + ACTIVE_PRESET_NAME_OFFSET, PRESET_NAME_SIZE);
    }
    if (strcmp(active, expected) != 0) {
        fprintf(stderr, "Recall preset: active name '%s', expected '%s'.\n", active, expected);
        return 1;
    }
    if (!session->capture && !dsp_configuration_valid(config)) {
        fputs("Preset recalled. The readback contains invalid channel settings.\n", stderr);
        return 1;
    }

    printf("Preset %c%02u: DSP ACK received, active slot, name, and %u blocks read back.\n",
           slot == 0 ? 'F' : 'U', slot, FIR_BLOCK_COUNT);
    return 0;
}

#ifdef DSP408_ENABLE_USB
int recall_mini_preset(struct session *session, unsigned slot, const char *previous_name)
{
    uint8_t expected[PRESET_NAME_SIZE] = "Default Preset";
    if (slot != 0) {
        const char *error = query_preset_availability(session, MINI_PRESET_COUNT);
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
        if (read_preset_label(session, slot, label, true) != 0)
            return 1;
        if (previous_name && strcmp(label, previous_name) != 0) {
            fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, label);
            return PRESET_SLOT_CHANGED;
        }
        memcpy(expected, session->response + HEADER_SIZE + 2, sizeof(expected));
    }

    uint8_t body[] = { RECALL_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0)
        return 1;
    const char *error = discard_pending_responses(session);
    if (error != NULL) {
        fprintf(stderr, "Recall preset: could not drain pending USB replies (%s).\n", error);
        return 1;
    }
    if (!preset_ack(session, body, sizeof(body), "Recall preset") || reset_deadline(session) != 0)
        return 1;

    for (unsigned block = 0; block < MINI_BLOCK_COUNT; block++) {
        error = query_mini_block(session, (uint8_t)block);
        if (error != NULL) {
            fprintf(stderr, "Recall preset: readback of block 0x%02X failed (%s).\n", block, error);
            return 1;
        }
        const uint8_t *data = session->response + HEADER_SIZE + 2;
        if (block == 0 && memcmp(data + ACTIVE_PRESET_NAME_OFFSET, expected, sizeof(expected)) != 0) {
            fputs("Recall preset: active name does not match the requested preset.\n", stderr);
            return 1;
        }
    }
    if (!check_active_slot(session, slot, MINI_PRESET_COUNT))
        return 1;

    error = discard_pending_responses(session);
    if (error == NULL)
        error = confirm_dsp_session(session, false);
    if (error != NULL) {
        fprintf(stderr, "Recall preset: USB session confirmation failed (%s).\n", error);
        return 1;
    }
    printf("Preset %c%02u: DSP ACK received, active slot, name, and %u blocks read back.\n",
           slot == 0 ? 'F' : 'U', slot, MINI_BLOCK_COUNT);
    return 0;
}
#endif

int store_preset(struct session *session, unsigned slot, const struct preset_store *store)
{
    char saved[PRESET_NAME_SIZE + 1], active[PRESET_NAME_SIZE + 1];
    if (read_preset_label(session, slot, saved, false) != 0)
        return 1;
    if (strcmp(saved, store->previous_name) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Reload the preset list.\n", slot, saved);
        return PRESET_SLOT_CHANGED;
    }

    uint8_t name[1 + PRESET_NAME_SIZE] = { SET_PRESET_NAME_CMD };
    memset(name + 1, ' ', PRESET_NAME_SIZE);
    memcpy(name + 1, store->name, strlen(store->name));
    if (!preset_ack(session, name, sizeof(name), "Name preset"))
        return 1;

    // A correlated directory reply separates the two writes' identical ACKs.
    if (read_preset_label(session, slot, saved, false) != 0)
        return 1;
    if (strcmp(saved, store->previous_name) != 0) {
        fprintf(stderr, "Preset U%02u is now named '%s'. Read the current state and preset list again.\n", slot, saved);
        return 1;
    }

    uint8_t body[] = { STORE_PRESET_CMD, (uint8_t)slot };
    if (reset_deadline_with_timeout(session, PRESET_ACK_TIMEOUT_MS) != 0 ||
        !preset_ack(session, body, sizeof(body), "Store preset") || reset_deadline(session) != 0)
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
    if (read_preset_label(session, slot, saved, false) != 0 || read_preset_label(session, 0, active, false) != 0)
        return 1;
    if (strcmp(saved, store->name) != 0 || strcmp(active, store->name) != 0) {
        fprintf(stderr, "Preset U%02u: stored name '%s', active name '%s', expected '%s'.\n",
                slot, saved, active, store->name);
        return 1;
    }
    if (!check_active_slot(session, slot, PRESET_COUNT))
        return 1;

    printf("Preset U%02u stored and directory entry verified by readback.\n", slot);
    return 0;
}
