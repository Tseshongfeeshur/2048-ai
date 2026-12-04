// Expectimax core for 2048, derived from nneonneo/2048-ai (MIT, (c) 2014-2019 Robert Xiao).
// Same search and heuristic, same float evaluation order => bit-identical move scores.
// Freestanding: builds to wasm32 without libc. See build.sh.
#include <stdint.h>
typedef uint64_t u64; typedef uint32_t u32; typedef uint16_t u16;
#define EXPORT __attribute__((visibility("default")))

#define CPROB_THRESH 0.0001f
#define CACHE_DEPTH_LIMIT 15
#define MIN_BITS 14
#define MAX_BITS 21   /* 2^21 * 16 B = 32 MiB of address space */

static u16 row_left[65536], row_right[65536];
static float heur_table[65536];

typedef struct { u64 key; float val; u32 tag; } entry_t;  /* tag = generation<<4 | depth */
static entry_t table[1u << MAX_BITS];
static u32 gen, bits = 16, mask, used, max_used;
static int curdepth, depth_limit, overflow;

static u16 reverse_row(u16 r) {
    return (u16)((r >> 12) | ((r >> 4) & 0x00F0) | ((r << 4) & 0x0F00) | (r << 12));
}

EXPORT void init(void) {
    for (u32 row = 0; row < 65536; ++row) {
        int line[4] = { row & 15, (row >> 4) & 15, (row >> 8) & 15, (row >> 12) & 15 };
        float sum = 0; int empty = 0, merges = 0, prev = 0, counter = 0;
        for (int i = 0; i < 4; ++i) {
            int k = line[i];
            sum += (double)(k * k * k) * __builtin_sqrt((double)k);          /* k^3.5 */
            if (k == 0) empty++;
            else {
                if (prev == k) counter++;
                else if (counter > 0) { merges += 1 + counter; counter = 0; }
                prev = k;
            }
        }
        if (counter > 0) merges += 1 + counter;
        float ml = 0, mr = 0;
        for (int i = 1; i < 4; ++i) {
            double a = line[i-1], b = line[i];
            if (line[i-1] > line[i]) ml += a*a*a*a - b*b*b*b;
            else                     mr += b*b*b*b - a*a*a*a;
        }
        heur_table[row] = 200000.0f + 270.0f * empty + 700.0f * merges
                        - 47.0f * (mr < ml ? mr : ml) - 11.0f * sum;

        for (int i = 0; i < 3; ++i) {
            int j;
            for (j = i + 1; j < 4; ++j) if (line[j]) break;
            if (j == 4) break;
            if (!line[i]) { line[i] = line[j]; line[j] = 0; i--; }
            else if (line[i] == line[j]) { if (line[i] != 15) line[i]++; line[j] = 0; }
        }
        u16 res = (u16)(line[0] | line[1] << 4 | line[2] << 8 | line[3] << 12);
        row_left[row] = res;
        row_right[reverse_row((u16)row)] = reverse_row(res);
    }
}

static inline u64 transpose(u64 x) {
    u64 a = (x & 0xF0F00F0FF0F00F0FULL) | ((x & 0x0000F0F00000F0F0ULL) << 12)
          | ((x & 0x0F0F00000F0F0000ULL) >> 12);
    return (a & 0xFF00FF0000FF00FFULL) | ((a & 0x00FF00FF00000000ULL) >> 24)
         | ((a & 0x00000000FF00FF00ULL) << 24);
}

static inline u64 shift_rows(const u16 *t, u64 b) {
    return (u64)t[b & 0xFFFF] | (u64)t[(b >> 16) & 0xFFFF] << 16
         | (u64)t[(b >> 32) & 0xFFFF] << 32 | (u64)t[b >> 48] << 48;
}

static inline float rows_sum(u64 b) {
    return heur_table[b & 0xFFFF] + heur_table[(b >> 16) & 0xFFFF]
         + heur_table[(b >> 32) & 0xFFFF] + heur_table[b >> 48];
}

static float chance_node(u64 board, float cprob);

/* Max node whose children are all leaves: no recursion, no cache, no redundant transposes. */
static float max_node_leaf(u64 board) {
    float best = 0.0f, v;
    u64 t = transpose(board), n;
#define VERT(tab) n = shift_rows(tab, t); if (n != t) { v = rows_sum(transpose(n)) + rows_sum(n); if (v > best) best = v; }
#define HORZ(tab) n = shift_rows(tab, board); if (n != board) { v = rows_sum(n) + rows_sum(transpose(n)); if (v > best) best = v; }
    VERT(row_left) VERT(row_right) HORZ(row_left) HORZ(row_right)
    return best;
}

static float max_node(u64 board, float cprob) {
    float best = 0.0f;
    u64 t = transpose(board), next[4];
    next[0] = transpose(shift_rows(row_left, t));
    next[1] = transpose(shift_rows(row_right, t));
    next[2] = shift_rows(row_left, board);
    next[3] = shift_rows(row_right, board);
    curdepth++;
    for (int m = 0; m < 4; ++m)
        if (next[m] != board) { float v = chance_node(next[m], cprob); if (v > best) best = v; }
    curdepth--;
    return best;
}

static inline u32 slot_of(u64 key) { return (u32)((key * 0x9E3779B97F4A7C15ULL) >> (64 - bits)); }

static float chance_node(u64 board, float cprob) {
    if (cprob < CPROB_THRESH || curdepth >= depth_limit)
        return rows_sum(board) + rows_sum(transpose(board));
    if (overflow) return 0.0f;   /* result is discarded; search restarts with a bigger table */

    const int cacheable = curdepth < CACHE_DEPTH_LIMIT;
    if (cacheable) {
        for (u32 i = slot_of(board); table[i].tag >> 4 == gen; i = (i + 1) & mask)
            if (table[i].key == board) {
                if ((int)(table[i].tag & 15) <= curdepth) return table[i].val;
                break;
            }
    }

    u64 x = board;
    x |= x >> 2; x |= x >> 1;
    u64 empties = ~x & 0x1111111111111111ULL;      /* bit set at each empty nibble */
    int num_open = __builtin_popcountll(empties);
    cprob /= num_open;

    /* All children of this node are at the same depth: decide once whether they are leaves. */
    const int leaf_children = curdepth + 1 >= depth_limit;
    const float p2 = cprob * 0.9f, p4 = cprob * 0.1f;
    float res = 0.0f;
    while (empties) {
        u64 tile = empties & -empties;
        empties ^= tile;
        float a, b;
        /* a child chance node is a leaf if depth is exhausted OR its probability is too low */
        if (leaf_children || p2 < CPROB_THRESH) a = max_node_leaf(board | tile);
        else a = max_node(board | tile, p2);
        if (leaf_children || p4 < CPROB_THRESH) b = max_node_leaf(board | tile << 1);
        else b = max_node(board | tile << 1, p4);
        res += a * 0.9f;
        res += b * 0.1f;
    }
    res = res / num_open;

    if (cacheable) {
        u32 i = slot_of(board);
        while (table[i].tag >> 4 == gen && table[i].key != board) i = (i + 1) & mask;
        if (table[i].tag >> 4 != gen) {
            if (used >= (mask >> 1) + (mask >> 3)) {          /* ~62% load */
                if (bits < MAX_BITS) { overflow = 1; return res; }
                if (used >= mask - (mask >> 3)) return res;   /* max size: stop inserting */
            }
            used++;
        }
        table[i].key = board; table[i].val = res; table[i].tag = gen << 4 | (u32)curdepth;
    }
    return res;
}

static int distinct_tiles(u64 b) {
    u32 set = 0;
    for (; b; b >>= 4) set |= 1u << (b & 15);
    return __builtin_popcount(set >> 1);
}

/* Board = rows 0..3 from least significant 16 bits; lo = rows 0,1; hi = rows 2,3.
   dir: 0 up, 1 down, 2 left, 3 right. Returns 0 for an illegal move. */
EXPORT float score_move(u32 lo, u32 hi, int dir) {
    u64 board = (u64)hi << 32 | lo, n;
    if (dir < 2) n = transpose(shift_rows(dir == 0 ? row_left : row_right, transpose(board)));
    else n = shift_rows(dir == 2 ? row_left : row_right, board);
    if (n == board) return 0.0f;
    depth_limit = distinct_tiles(board) - 2;
    if (depth_limit < 3) depth_limit = 3;

    /* size the table from the largest recent search: small tables stay in CPU cache */
    bits = MIN_BITS;
    while (bits < MAX_BITS && (1u << bits) < max_used * 2) bits++;
    float r;
    for (;;) {
        mask = (1u << bits) - 1;
        if (++gen >= (1u << 28)) { __builtin_memset(table, 0, sizeof table); gen = 1; }
        used = 0; curdepth = 0; overflow = 0;
        r = chance_node(n, 1.0f);
        if (!overflow) break;
        bits++;
    }
    max_used = used > max_used - (max_used >> 4) ? used : max_used - (max_used >> 4);
    return (float)(r + 1e-6);
}
