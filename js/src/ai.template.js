/**
 * 2048 AI — nneonneo/2048-ai 的 expectimax（WebAssembly + Web Worker 版）
 *
 * 搜索核心见 js/src/solver.c，本文件由 js/src/build.sh 生成（不要手改下面的 base64）。
 * 评分、剪枝阈值、搜索深度、浮点运算顺序均与上游 C++ 一致，
 * 每个方向使用独立置换表，因此四个方向可以并行计算且结果不变。
 *
 * 棋盘：4 个 16-bit 行，每格 4 bit 存 log2(值)，nibble 0 = 第 0 列。
 * 搜索方向：0=上 1=下 2=左 3=右；游戏方向：0=上 1=右 2=下 3=左。
 *
 * ---------------------------------------------------------------------------
 * Search and heuristic derived from nneonneo/2048-ai, MIT License.
 * Copyright (c) 2014-2019 Robert Xiao <nneonneo@gmail.com> and contributors.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 * ---------------------------------------------------------------------------
 */
(function () {
  'use strict';

  /** 自动模式下两步之间的最短间隔（毫秒），留给动画；设 0 为全速 */
  const MOVE_INTERVAL = 100;
  const MAX_WORKERS = 4;
  /** 计算期间棋盘连续被手动修改这么多次后停止 */
  const MAX_STALE = 3;
  const SOLVER_TO_GAME_DIR = [0, 2, 3, 1];
  const DIR_NAMES = ['up', 'right', 'down', 'left'];

  const WASM_BASE64 = '__WASM_BASE64__';

  function wasmBytes() {
    return Uint8Array.from(atob(WASM_BASE64), (c) => c.charCodeAt(0));
  }

  async function instantiate(bytes) {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    instance.exports.init();
    return instance.exports;
  }

  // 通过 toString() 注入 Worker，不能引用外部变量
  function workerMain() {
    let core;
    self.onmessage = async (e) => {
      const msg = e.data;
      if (msg.bytes) {
        core = WebAssembly.instantiate(msg.bytes, {}).then(({ instance }) => {
          instance.exports.init();
          return instance.exports;
        });
        return;
      }
      try {
        const x = await core;
        self.postMessage({ score: x.score_move(msg.lo, msg.hi, msg.dir) });
      } catch (err) {
        self.postMessage({ error: String(err) });
      }
    };
  }

  /** Worker 池；Worker 不可用或出错时退回主线程计算 */
  class Solver {
    constructor() {
      this.queue = [];
      this.idle = [];
      this.workers = [];
      this.local = null;
      this.broken = false;
      try {
        const url = URL.createObjectURL(
          new Blob([`(${workerMain})()`], { type: 'text/javascript' })
        );
        const count = Math.max(1, Math.min(MAX_WORKERS, navigator.hardwareConcurrency || 2));
        const bytes = wasmBytes();
        for (let i = 0; i < count; i++) {
          const w = new Worker(url);
          w.task = null;
          w.onmessage = (e) => this._done(w, e.data);
          w.onerror = (e) => { e.preventDefault(); this._fallback(e.message); };
          w.postMessage({ bytes });
          this.workers.push(w);
          this.idle.push(w);
        }
      } catch (err) {
        this._fallback(err);
      }
    }

    /** @returns {Promise<number>} 搜索方向 0..3；无路可走时为 -1 */
    async bestMove(rows) {
      const lo = (rows[0] | (rows[1] << 16)) >>> 0;
      const hi = (rows[2] | (rows[3] << 16)) >>> 0;
      const scores = await Promise.all(
        [0, 1, 2, 3].map((dir) => this._score({ lo, hi, dir }))
      );
      let best = 0;
      let bestDir = -1;
      for (let dir = 0; dir < 4; dir++) {
        if (scores[dir] > best) {
          best = scores[dir];
          bestDir = dir;
        }
      }
      return bestDir;
    }

    _score(args) {
      return new Promise((resolve, reject) => {
        this.queue.push({ args, resolve, reject });
        this._pump();
      });
    }

    _pump() {
      if (this.broken) {
        const tasks = this.queue.splice(0);
        if (!tasks.length) return;
        this.local = this.local || instantiate(wasmBytes());
        for (const t of tasks) {
          this.local.then((x) => {
            // 让出一帧，使界面在回退模式下仍能刷新
            setTimeout(() => t.resolve(x.score_move(t.args.lo, t.args.hi, t.args.dir)), 0);
          }, t.reject);
        }
        return;
      }
      while (this.idle.length && this.queue.length) {
        const w = this.idle.pop();
        w.task = this.queue.shift();
        w.postMessage(w.task.args);
      }
    }

    _done(w, data) {
      const task = w.task;
      if (!task) return;
      if (data.error) {
        this._fallback(data.error);
        return;
      }
      w.task = null;
      this.idle.push(w);
      task.resolve(data.score);
      this._pump();
    }

    _fallback(reason) {
      if (this.broken) return;
      console.warn('AI worker unavailable, using main thread:', reason);
      this.broken = true;
      for (const w of this.workers) {
        if (w.task) this.queue.push(w.task);
        w.terminate();
      }
      this.workers = [];
      this.idle = [];
      this._pump();
    }
  }

  let solver = null;
  const getSolver = () => solver || (solver = new Solver());

  /** Grid.cells[x][y] → 4 个行值 */
  function grid_to_rows(grid) {
    const rows = [0, 0, 0, 0];
    for (let x = 0; x < 4; x++) {
      for (let y = 0; y < 4; y++) {
        const tile = grid.cells[x][y];
        // 4 bit 最大表示 32768；更大的方块按 32768 处理，避免污染相邻格
        if (tile) rows[y] |= Math.min(15, 31 - Math.clz32(tile.value)) << (4 * x);
      }
    }
    return rows;
  }

  const rows_equal = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function print_rows(rows) {
    console.log(rows.map((r) =>
      [0, 4, 8, 12].map((s) => {
        const n = (r >> s) & 0xf;
        return String(n ? 1 << n : 0).padStart(6);
      }).join('')
    ).join('\n'));
  }

  class AIController {
    /** @param {GameManager} gameManager */
    constructor(gameManager) {
      this.gm = gameManager;
      this.running = false;
      this.paused = false;
      this._session = 0;   // 每次 start/stop/restart 递增，使在途结果作废
      this._stepping = false;
      this._moveCount = 0;
      this._totalTime = 0;

      gameManager.inputManager.on('keepPlaying', () => {
        if (this.running && this.paused) {
          this.paused = false;
          this._run(++this._session);
        }
      });
      gameManager.inputManager.on('restart', () => {
        this._session++;
        if (this.running) this.stop();
      });
    }

    start() {
      if (this.running) return;
      this.running = true;
      this.paused = false;
      this._moveCount = 0;
      this._totalTime = 0;
      this._run(++this._session);
    }

    stop() {
      this._session++;
      this.running = false;
      this.paused = false;
      if (this._moveCount > 0) {
        console.log(`AI: ${this._moveCount} moves, ${(this._totalTime / this._moveCount).toFixed(0)} ms/move`);
      }
    }

    /** 走一步（Hint 按钮）。自动运行中或上一步未算完时忽略 */
    async stepOnce() {
      if (this._stepping || (this.running && !this.paused) || this.gm.isGameTerminated()) return;
      this._stepping = true;
      const session = this._session;
      try {
        const rows = grid_to_rows(this.gm.grid);
        const dir = await getSolver().bestMove(rows);
        if (dir >= 0 && session === this._session && rows_equal(rows, grid_to_rows(this.gm.grid))) {
          this.gm.move(SOLVER_TO_GAME_DIR[dir]);
          console.log(`AI: move ${DIR_NAMES[SOLVER_TO_GAME_DIR[dir]]}`);
        }
      } catch (err) {
        console.error('AI failed:', err);
      } finally {
        this._stepping = false;
      }
    }

    async _run(session) {
      let stale = 0;
      try {
        while (session === this._session) {
          if (this.gm.isGameTerminated()) {
            if (this.gm.won && !this.gm.keepPlaying) this.paused = true;  // 等用户点 Keep going
            else this.stop();
            return;
          }
          const rows = grid_to_rows(this.gm.grid);
          const t0 = performance.now();
          const dir = await getSolver().bestMove(rows);
          const elapsed = performance.now() - t0;
          if (session !== this._session) return;

          // 计算期间用户手动走过：丢弃结果
          if (!rows_equal(rows, grid_to_rows(this.gm.grid))) {
            if (++stale >= MAX_STALE) { this.stop(); return; }
            continue;
          }
          stale = 0;
          if (dir < 0) { this.stop(); return; }

          this.gm.move(SOLVER_TO_GAME_DIR[dir]);
          this._moveCount++;
          this._totalTime += elapsed;
          await sleep(Math.max(0, MOVE_INTERVAL - elapsed));
        }
      } catch (err) {
        console.error('AI failed:', err);
        if (session === this._session) this.stop();
      }
    }
  }

  function createAI(gameManager) {
    if (window._aiController) window._aiController.stop();
    const ai = (window._aiController = new AIController(gameManager));

    window.startAI = () => window._aiController.start();
    window.stopAI = () => window._aiController.stop();
    window.stepAI = () => window._aiController.stepOnce();

    document.getElementById('algo-start-button').addEventListener('click', () => window.startAI());
    document.getElementById('algo-stop-button').addEventListener('click', () => window.stopAI());
    document.getElementById('algo-hint-button').addEventListener('click', () => window.stepAI());
    return ai;
  }

  window.AIController = AIController;
  window.createAI = createAI;
  // 调试用（_ai_find_best_move 现在返回 Promise）
  window._ai_grid_to_rows = grid_to_rows;
  window._ai_find_best_move = (rows) => getSolver().bestMove(rows);
  window._ai_print_rows = print_rows;

  // application.js 给 window.gameManager 赋值时自动初始化
  let gm = window.gameManager;
  if (gm) createAI(gm);
  Object.defineProperty(window, 'gameManager', {
    configurable: true,
    enumerable: true,
    get: () => gm,
    set: (val) => {
      gm = val;
      if (val && !window._aiController) createAI(val);
    },
  });
})();
