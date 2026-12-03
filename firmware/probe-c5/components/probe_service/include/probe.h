/*
 * Probe lifecycle orchestration (C side; called from C++ app_main via
 * explicit extern "C" linkage — an intentional design choice, see README).
 */
#ifndef PROBE_H
#define PROBE_H

#ifdef __cplusplus
extern "C" {
#endif

/* Initialize the scaffold: identity, board-profile check, seam stubs. */
void probe_init(void);

#ifdef __cplusplus
}
#endif

#endif /* PROBE_H */
