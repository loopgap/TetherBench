/*
 * Identity reporting implementation. Values are derived from the board
 * profile so an unidentified board can never present itself as a real one.
 */
#include "identity.h"

#include "board_profile.h"

const probe_identity_t *identity_get(void)
{
    /* Function-local static: initialized on first call from the live board
     * profile. Fields are pointers to string literals plus scalars; no
     * ownership or lifetime concerns. */
    static probe_identity_t identity;
    const probe_board_profile_t *board = board_profile_get();

    identity.firmware_name = "tetherbench-probe-c5";
    identity.firmware_version = "unbuilt-scaffold"; /* TODO: replace when a build exists; do not claim a version before then */
    identity.board_name = board->name;
    identity.board_identified = board->identified != 0;
    return &identity;
}
