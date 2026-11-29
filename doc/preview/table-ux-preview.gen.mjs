import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const root = 'D:/CodeProject/Agent/library/dsh-library'
const clientPath = join(root, 'plugins/dsh-book-select/client.js')
const client = await readFile(clientPath, 'utf8')

// Take the stylesheet the panel really ships, verbatim.
const start = client.indexOf('const CSS = `')
const open = client.indexOf('\n', start) + 1
const end = client.indexOf('\n    `', open)
if (start < 0 || end < 0) throw new Error('找不到 CSS 块')
const css = client.slice(open, end)

// The light theme tokens the host hands to the panel.
const theme = `
:root {
  --dsw-alias-bg-base: #fff;
  --dsw-alias-bg-layer-1: #fff;
  --dsw-alias-bg-layer-2: #fff;
  --dsw-alias-bg-overlay: #e9ecf2;
  --dsw-alias-border-l1: #0000000a;
  --dsw-alias-border-l2: #0000001a;
  --dsw-alias-brand-primary: #0f1115;
  --dsw-alias-label-primary: #0f1115;
  --dsw-alias-label-secondary: #61666b;
  --dsw-alias-state-error-primary: #ec1313;
  --dsw-alias-state-idle-primary: #d4d4d4;
  --dsw-alias-state-success-primary: #22c55e;
  --dsw-alias-state-warn-primary: #f59e0b;
}
body { margin:0; background:#f6f7f9; font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif; }
.preview { max-width: 1180px; margin: 0 auto; padding: 18px 16px 28px; }
.caption { font-size: 12px; color:#61666b; margin: 0 0 12px; line-height:1.6; }
.caption b { color:#0f1115; }
`

const books = [
  {
    no: '12', title: '中国唐代绘画中的山水观念与图像谱系研究', author: '李文远', publisher: '中华书局', cls: 'J209.2', year: '2023', price: '128', pages: '420页',
    status: 'passed', source: '大模型', reason: 'I 类分类号但出版社不在白名单内，按内容排除规则复核后未发现排除项，予以通过。',
    hint: '',
  },
  {
    no: '13', title: '中国哲学史（修订本）', author: '冯友兰', publisher: '商务印书馆', cls: 'B241', year: '2021', price: '86', pages: '980页',
    status: 'passed', source: '大模型', reason: 'B 类哲学类目，出版社属优先保留名单，内容为通史性著作，符合馆藏要求，通过。',
    hint: '',
  },
  {
    no: '14', title: '近代中国科学思想史', author: '王鸿生', publisher: '科学技术文献出版社', cls: 'N09', year: '2019', price: '59', pages: '310页',
    status: 'rejected', source: '大模型', reason: '命中规则第 2 条「xxx学史类研究」：本书以学科史为研究对象，按内容排除规则不予采购。',
    hint: '',
  },
  {
    no: '15', title: '2024 年中国县域经济发展报告', author: '省统计局', publisher: '中国统计出版社', cls: 'F323.2', year: '2024', price: '168', pages: '260页',
    status: 'rejected', source: '大模型', reason: '命中规则第 25 条「所有年鉴、地方志」：属年度统计资料，不符合采选范围。',
    hint: '书名或内容简介出现敏感词：年鉴',
  },
  {
    no: '16', title: '红楼梦（影印本）', author: '曹雪芹', publisher: '人民文学出版社', cls: 'I242.4', year: '2008', price: '680', pages: '1200页',
    status: 'rejected', source: '硬规则', reason: '规则二-1：图书定价>500元', hint: '',
  },
  {
    no: '17', title: '江南水利史话', author: '周志和', publisher: '水利水电出版社', cls: 'TV12', year: '2022', price: '45', pages: '288页',
    status: 'review', source: '大模型', reason: '无法判定：内容与馆藏方向相关，但未提供足够依据判断是否与既有馆藏重复，转待复审。',
    hint: '',
  },
  {
    no: '18', title: '日本动漫文化研究', author: '孙五', publisher: '某大学出版社', cls: 'J954', year: '2020', price: '68', pages: '260页',
    status: 'pending', source: '', reason: '', hint: '书名或内容简介出现敏感词：日本',
  },
]

const badgeClass = { passed: 'passed', rejected: 'rejected', review: 'review', pending: 'pending', failed: 'failed' }
const badgeText = { passed: '通过', rejected: '排除', review: '待复审', pending: '待判定', failed: '失败' }
const selectOptions = (current) => ['passed', 'rejected', 'review', 'pending', 'failed']
  .map((status) => `<option${status === current ? ' selected' : ''}>${badgeText[status]}</option>`).join('')

const row = (book, index) => `
        <tr>
          <td style="color:var(--bsx-faint);font-variant-numeric:tabular-nums">${book.no}</td>
          <td>
            <button type="button" class="bsx-title-toggle bsx-clamp">▸ ${book.title}</button>
            <div class="bsx-meta">${book.author}</div>
            ${book.hint === '' ? '' : `<div class="bsx-meta">敏感词提示 · ${book.hint}</div>`}
          </td>
          <td title="${book.publisher}"><div class="bsx-clamp one">${book.publisher}</div></td>
          <td style="font-family:ui-monospace,Menlo,monospace;font-size:11px">${book.cls}</td>
          <td class="bsx-num">${book.year}</td>
          <td class="bsx-num">${book.price}</td>
          <td class="bsx-num">${book.pages}</td>
          <td>
            <span class="bsx-badge ${badgeClass[book.status]}">${badgeText[book.status]}</span>
            ${book.source === '' ? '' : `<div class="bsx-meta">${book.source}</div>`}
          </td>
          <td>
            ${book.reason === '' ? '<div class="bsx-meta">—</div>' : `<div class="bsx-reason bsx-reason-clamp" title="${book.reason}">${book.reason}</div>`}
            <select class="bsx-select">${selectOptions(book.status)}</select>
          </td>
          <td><textarea class="bsx-note" rows="2" placeholder="写点你自己的判断…"></textarea></td>
        </tr>`

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>选书工作台 · 表格改版预览</title>
<style>${theme}${css}</style>
<style>
  .bsx-root { padding: 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background: var(--dsw-alias-bg-base); }
</style>
</head>
<body>
<div class="preview">
  <p class="caption"><b>预览稿</b>：用插件真实 CSS（<code>client.js</code> 的 <code>const CSS</code> 块）+ 宿主亮色主题变量渲染，<b>不是真机截图</b>。数据为真实书单风格样例。</p>
  <div class="bsx-root">
    <div class="bsx-body" style="padding:0">
      <div style="display:flex;flex-direction:column;gap:8px">

        <div class="bsx-row">
          <div class="bsx-chips">
            <button class="bsx-chip">全部 626</button>
            <button class="bsx-chip active">通过 626</button>
            <button class="bsx-chip">排除 878</button>
            <button class="bsx-chip">待复审 13</button>
            <button class="bsx-chip">失败 0</button>
          </div>
          <button class="bsx-btn primary">批量改判</button>
          <div class="bsx-row" style="flex:1;justify-content:flex-end;min-width:320px">
            <input class="bsx-input" placeholder="搜索书名、出版社、批注…" />
            <span class="bsx-hint">导出 通过 626 本</span>
            <button class="bsx-btn">导出 CSV</button>
            <button class="bsx-btn">导出 Excel</button>
          </div>
        </div>

        <div class="bsx-batchbar">
          <span class="bsx-hint">把当前筛选出的 626 本（通过）一起改为</span>
          <label class="bsx-hint" style="display:flex;align-items:center;gap:6px">改为
            <select class="bsx-select"><option selected>排除</option><option>通过</option><option>待复审</option><option>待判定</option></select>
          </label>
          <button class="bsx-btn small primary">确认改判 626 本</button>
          <button class="bsx-btn small">取消</button>
        </div>

        <div class="bsx-table-wrap">
          <table class="bsx-table">
            <colgroup>
              <col style="width:46px"><col style="width:200px"><col style="width:112px"><col style="width:78px">
              <col style="width:52px"><col style="width:58px"><col style="width:62px"><col style="width:68px"><col><col style="width:120px">
            </colgroup>
            <thead><tr>
              <th>序号</th>
              <th aria-sort="none"><button class="bsx-sort">书名</button></th>
              <th aria-sort="none"><button class="bsx-sort">出版社</button></th>
              <th aria-sort="none"><button class="bsx-sort">分类号</button></th>
              <th class="bsx-num" aria-sort="none"><button class="bsx-sort">出版年</button></th>
              <th class="bsx-num" aria-sort="descending"><button class="bsx-sort">价格<span class="bsx-sort-mark">▼</span></button></th>
              <th class="bsx-num" aria-sort="none"><button class="bsx-sort">页码</button></th>
              <th aria-sort="none"><button class="bsx-sort">状态</button></th>
              <th>判定依据 / 改判</th>
              <th>批注</th>
            </tr></thead>
            <tbody>
${books.map((book) => row(book)).join('\n')}
              <tr>
                <td colspan="10" style="background:var(--dsw-alias-bg-layer-1);padding:10px 12px">
                  <div style="display:flex;flex-direction:column;gap:6px">
                    <div class="bsx-reason">判定依据：命中规则第 2 条「xxx学史类研究」：本书以学科史为研究对象，按内容排除规则不予采购。</div>
                    <div style="white-space:pre-wrap;line-height:1.6">全书以中国近代科学思想的形成脉络为主线，分四章讨论早期科学传播、学科建制、实验观念与战时科学组织。</div>
                    <div class="bsx-hint">ISBN 9787020000015 · 版次 1版</div>
                    <div class="bsx-hint">敏感词提示：书名或内容简介出现敏感词：年鉴</div>
                    <div style="display:flex;flex-direction:column;gap:4px">
                      <div class="bsx-hint">批注</div>
                      <textarea class="bsx-note bsx-note-detail" rows="3" placeholder="写点你自己的判断…"></textarea>
                    </div>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

      </div>
    </div>
  </div>
</div>
</body></html>`

const outDir = join(root, 'doc/preview')
await mkdir(outDir, { recursive: true })
const outFile = join(outDir, 'table-ux-preview.html')
await writeFile(outFile, html, 'utf8')
console.log(outFile)
