DouBlog 文章正文支持下列 Markdown 写法。Agent 可以直接读取本页的 Markdown 源文，按示例生成正文。

## 基础排版

- 标题：`#` 到 `######`。Setext 一级标题下一行写 `===`，二级写 `---`。阅读页会给标题生成页内目录。
- 段落：空一行分段。硬换行用行尾两个空格，或行尾 `\`。反斜杠用于转义，例如 \*字面星号\*。
- 行内：**粗体** / __粗体__，*斜体* / _斜体_，***粗斜体***，~~删除线~~，==高亮==，`行内代码`，H~2~O，X^2^。行内代码可用双反引号包住单反引号。
- 分隔线：单独一行 `---`、`***`、`___`。智能排版：(c) (r) (tm)、"引号"、--、---、...。实体：&copy;、&amp;、&#9733;。
- 表格：用竖线分列，表头下用 `---` 表示默认对齐，用冒号设置左、中、右对齐。

3. 有序列表可自定义起始序号，也支持 `1)`。
   - 无序列表使用 `-`、`*`、`+`，支持混合嵌套。
   - [x] 已完成
   - [ ] 待完成

> 普通引用。
>
> > 嵌套引用。

| 左对齐 | 居中 | 右对齐 |
| :--- | :---: | ---: |
| A\|B | **表格内样式** | 123 |

## 链接、图片与双链

- 链接：`[文字](https://example.com/ "标题")`、引用式 `[文字][ref]`、`[ref][]`、`[ref]`。定义写 `[ref]: https://example.com/`。
- 自动链接：<https://example.com/>、<docs@example.com>，裸 URL 和邮箱也可识别。页内可用 [属性锚点](#demo-attrs)。
- 图片：`![替代文字](图片地址 "图注"){width=240}` 或 `![替代文字][ref]`。有 title 时显示图注。支持 HTTP(S) 外链、上传后的 `/api/images/文件名`、项目内相对或绝对路径、GIF、PNG、JPEG、WebP 的 `data:image/…` 和当前页面有效的 `blob:` URL。点击图片可放大。
- 同库双链：[[agent-markdown-guide]]、[[语法完全指南]]、[[agent-markdown-guide|显示别名]]。先按英文标识查找，再按标题。找不到的目标显示灰色，代码内的 `[[双链]]` 保留原文。

## 代码、脚注与 HTML

围栏支持三个反引号或 `~~~`；四空格缩进也会生成代码块。围栏可写语言、行号和高亮范围，提供复制按钮：

```javascript {.line-numbers data-highlight="2,4-5"}
const title = "DouBlog"
const status = "published"
const tags = ["Markdown"]
console.log(title, status)
console.log(tags)
```

已注册的高亮语言：`xml`、`bash`、`c`、`cpp`、`csharp`、`css`、`markdown`、`diff`、`ruby`、`go`、`graphql`、`ini`、`java`、`javascript`、`json`、`kotlin`、`less`、`lua`、`makefile`、`perl`、`objectivec`、`php`、`php-template`、`plaintext`、`python`、`python-repl`、`r`、`rust`、`scss`、`shell`、`sql`、`swift`、`yaml`、`typescript`、`vbnet`、`wasm`。可以使用已注册的别名，例如 `js`、`py`。无法识别的语言按纯文本显示。

脚注支持命名[^ref]、重复引用[^ref]和行内写法^[这是一条行内脚注。]。定义可含多个段落，引用带返回链接。

知识库
: 定义列表的释义，可写多条。

API 的缩写全称可用定义行设置。

*[API]: Application Programming Interface

属性示例。{#demo-attrs .demo-note title="自定义提示"}

原生 HTML 可写行内标签和块，例如 <kbd>Ctrl</kbd>、`<details><summary>标题</summary>内容</details>`。`{#id .class key="value"}` 可附给链接、图片等。阅读页标题的 ID 由目录生成。

## 提示框

::: tip
tip
:::

::: info
info
:::

::: warning
warning
:::

::: danger
danger
:::

> [!NOTE]
> NOTE

> [!TIP]
> TIP

> [!IMPORTANT]
> IMPORTANT

> [!WARNING]
> WARNING

> [!CAUTION]
> CAUTION

## 数学与图表

- KaTeX：行内 `$...$`，块级 `$$...$$`。支持分数、积分、矩阵、`aligned` 多行对齐、`cases` 分段函数。块公式可用 `$$ (1)` 结尾编号。示例：$a^2+b^2=c^2$。
- Mermaid：围栏标记 `mermaid`，图内第一行为图表类型。图表可复制源码。

$$
\begin{bmatrix}1&2\\3&4\end{bmatrix}
$$

```mermaid
flowchart LR
    A[草稿] --> B[发布]
```

已验证的 Mermaid 类型：

- 流程与建模：`flowchart`、`sequenceDiagram`、`classDiagram`、`stateDiagram-v2`、`erDiagram`、`requirementDiagram`、`eventmodeling`、`swimlane-beta`、`C4Context`、`architecture-beta`、`block-beta`。
- 计划与结构：`gantt`、`journey`、`gitGraph`、`mindmap`、`timeline`、`kanban`、`treeView-beta`、`packet-beta`。
- 数据与分析：`pie`、`quadrantChart`、`xychart-beta`、`sankey-beta`、`radar-beta`、`treemap-beta`、`ishikawa-beta`、`venn-beta`、`wardley-beta`、`cynefin-beta`。
- 语法与诊断：`railroad-beta`、`railroad-ebnf-beta`、`railroad-abnf-beta`、`railroad-peg-beta`、`info`。

## Emoji

用 `:名称:` 生成 Emoji，例如 :smile: :heart:。支持部分颜文字快捷转换，例如 :)  ;)  :D  <3 。内置 150 个短码如下：

```text
:airplane: :anchor: :angry: :anguished: :aquarius: :aries: :astonished: :ballot_box_with_check: :bangbang: :black_circle:
:black_joker: :black_large_square: :black_medium_small_square: :black_medium_square: :black_nib: :black_small_square: :blush: :cancer: :capricorn: :cat:
:cloud: :coffee: :cold_sweat: :confounded: :confused: :copyright: :cow: :cry: :crying_cat_face: :curly_loop:
:disappointed: :disappointed_relieved: :dizzy_face: :eight_pointed_black_star: :eight_spoked_asterisk: :envelope: :exclamation: :expressionless: :fearful: :fist:
:fist_raised: :flushed: :frowning: :gemini: :grey_exclamation: :grey_question: :grin: :grinning: :hand: :heart:
:heart_eyes: :heart_eyes_cat: :heavy_check_mark: :heavy_division_sign: :heavy_exclamation_mark: :heavy_minus_sign: :heavy_multiplication_x: :heavy_plus_sign: :hotsprings: :hourglass:
:hushed: :information_source: :innocent: :interrobang: :joy: :joy_cat: :kissing: :kissing_cat: :kissing_closed_eyes: :kissing_heart:
:kissing_smiling_eyes: :laughing: :leo: :libra: :loop: :m: :mahjong: :mask: :monkey_face: :mouse:
:negative_squared_cross_mark: :neutral_face: :no_mouth: :open_mouth: :part_alternation_mark: :pencil2: :pensive: :persevere: :phone: :pisces:
:point_up: :pout: :pouting_cat: :question: :rage: :raised_hand: :recycle: :registered: :relieved: :sagittarius:
:satisfied: :scissors: :scorpius: :scream: :scream_cat: :sleeping: :sleepy: :smile: :smile_cat: :smiley:
:smiley_cat: :smiling_imp: :smirk: :smirk_cat: :snowflake: :sob: :sparkle: :sparkles: :star: :stuck_out_tongue:
:stuck_out_tongue_closed_eyes: :stuck_out_tongue_winking_eye: :sunglasses: :sunny: :sweat: :sweat_smile: :taurus: :telephone: :tired_face: :tm:
:umbrella: :unamused: :v: :virgo: :warning: :watch: :wavy_dash: :weary: :wheelchair: :white_check_mark:
:white_circle: :white_large_square: :white_medium_small_square: :white_medium_square: :white_small_square: :wink: :worried: :x: :yum: :zap:
```

[^ref]: 命名脚注示例。
