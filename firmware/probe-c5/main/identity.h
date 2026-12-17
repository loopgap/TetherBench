/*
 * Identity reporting seam.
 *
 * Provides the static, compile-time identity of this firmware and the board
 * it was configured for. Capability reporting is deliberately absent: the
 * scaffold claims no capabilities because none are verified on hardware.
 * Capability fields should be added together with the management protocol
 * decision (docs/adr/0002-device-protocol.md), which defines how they are
 * announced to the Gateway.
 *
 * No ESP-IDF includes: host-checkable with clang -fsyntax-only -std=c11.
 */
#ifndef PROBE_IDENTITY_H
#define PROBE_IDENTITY_H

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    const char *firmware_name;
    const char *firmware_version; /* honest label while unbuilt; not a release version */
    const char *board_name;       /* from the complete compiled board profile */
    bool board_identified;        /* profile-complete flag, not chip-detection status */
} probe_identity_t;

/* Returns the static identity. Never NULL. */
const probe_identity_t *identity_get(void);

#ifdef __cplusplus
}
#endif

#endif /* PROBE_IDENTITY_H */
