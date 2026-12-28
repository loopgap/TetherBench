#pragma once
#include "probe_core.h"

void com_release(void);
void com_reap(uint64_t now);
size_t com_reply(const struct tb_frame *request, uint8_t *response, uint64_t now);
