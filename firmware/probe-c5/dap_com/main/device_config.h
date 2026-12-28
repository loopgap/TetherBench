#pragma once

// WT9932C5-TINY F405 two-wire fixture. The RPC also verifies role order.
#define TB_SWD_ONLY 1
#define COM_SWCLK 9
#define COM_SWDIO 8
#define TB_ALLOWED_GPIO_MASK ((1u << COM_SWCLK) | (1u << COM_SWDIO))
