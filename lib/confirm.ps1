# 桌面原生确认窗口（Win32 / WinForms）。
#
# 由 lib/native.mjs 以 `powershell.exe -File confirm.ps1` 拉起，
# 待确认内容通过环境变量 DSH_CONFIRM_PAYLOAD 指向的 JSON 文件传入。
#
# 退出码约定（与项目其它组件一致）：
#   6  = 允许这一次
#   7  = 拒绝
#   别的 = 没拿到结论（超时 / 窗口被关 / 脚本出错），调用方按拒绝处理

param()

$ErrorActionPreference = 'Stop'

function Exit-With([int]$code) {
  [System.Windows.Forms.Application]::Exit()
  exit $code
}

# 诊断日志：设了 DSH_CONFIRM_DEBUG 才写。窗口起不来时这是唯一能看到真相的地方。
function Dbg([string]$text) {
  if (-not $env:DSH_CONFIRM_DEBUG) { return }
  try {
    Add-Content -LiteralPath $env:DSH_CONFIRM_DEBUG -Value ('{0:HH:mm:ss.fff} {1}' -f (Get-Date), $text) -Encoding UTF8
  } catch { }
}

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
} catch {
  exit 3
}

$payloadPath = $env:DSH_CONFIRM_PAYLOAD
if ([string]::IsNullOrEmpty($payloadPath) -or -not (Test-Path -LiteralPath $payloadPath)) {
  exit 3
}

$payload = $null
try {
  $payload = Get-Content -LiteralPath $payloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
  exit 3
}

$toolName   = [string]$payload.toolName
$title      = [string]$payload.title
$headline   = [string]$payload.headline
$hint       = [string]$payload.hint
$session    = [string]$payload.sessionTitle
$workspace  = [string]$payload.workspace
$groupLabel = [string]$payload.groupLabel
$quizId     = [string]$payload.quiz.id
$quizText   = [string]$payload.quiz.text
$quizEffort = [string]$payload.quiz.effort
$quizNote   = [string]$payload.quizNote
# 年级阶梯（宿主下发）。没有就退化成「只有一道题」。
$grades = @()
if ($payload.grades) { $grades = @($payload.grades) }
$quizLevel = [string]$payload.quiz.level

# ── 难度配色 ────────────────────────────────────────────────────────────
# 统一白色 —— 早先每档一个颜色，用户说太花，改回纯白。
# 只靠字体加粗区分「这是难度」，不再按学段染彩虹色。
$gradeColor = [System.Drawing.Color]::White
$timeout    = 0
try { $timeout = [int]$payload.timeoutSeconds } catch { $timeout = 0 }

# ── 窗口 ────────────────────────────────────────────────────────────────
$form = New-Object System.Windows.Forms.Form
$form.Text            = '调用确认：这一步要开跑吗？'
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.MaximizeBox     = $false
$form.MinimizeBox     = $true
$form.StartPosition   = [System.Windows.Forms.FormStartPosition]::Manual
$form.TopMost         = $true
$form.Width           = 720
$form.Height          = 520
$form.BackColor       = [System.Drawing.Color]::FromArgb(32, 33, 36)
$form.ForeColor       = [System.Drawing.Color]::FromArgb(232, 234, 237)
$form.Font            = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$form.ShowInTaskbar   = $true

$accent = [System.Drawing.Color]::FromArgb(255, 176, 32)

# 顶部标题行
$labelTool = New-Object System.Windows.Forms.Label
$labelTool.Text      = if ($toolName) { "工具 $toolName" } else { '工具调用' }
$labelTool.Font      = New-Object System.Drawing.Font('Microsoft YaHei UI', 11, [System.Drawing.FontStyle]::Bold)
$labelTool.ForeColor = $accent
$labelTool.AutoSize  = $true
$labelTool.Location  = New-Object System.Drawing.Point(24, 20)
$form.Controls.Add($labelTool)

$labelGroup = New-Object System.Windows.Forms.Label
$labelGroup.Text      = if ($groupLabel) { $groupLabel } else { '' }
$labelGroup.ForeColor = [System.Drawing.Color]::FromArgb(154, 160, 166)
$labelGroup.AutoSize  = $true
$labelGroup.Location  = New-Object System.Drawing.Point(24, 52)
$form.Controls.Add($labelGroup)

# 顶部单行摘要（路径 / 命令首行）—— 太长的部分靠省略号，完整内容在下面正文框里
$labelTitle = New-Object System.Windows.Forms.Label
$labelTitle.Text         = if ($headline) { $headline } elseif ($title) { $title } else { '' }
$labelTitle.ForeColor    = [System.Drawing.Color]::FromArgb(200, 205, 212)
$labelTitle.Font         = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
$labelTitle.AutoEllipsis = $true
$labelTitle.AutoSize     = $false
$labelTitle.Width        = 660
$labelTitle.Height       = 22
$labelTitle.Location     = New-Object System.Drawing.Point(24, 80)
$form.Controls.Add($labelTitle)

# 正文（完整命令 / 要写入的内容）
# ⚠️ 必须优先用 $title：$headline 是给顶部那一行用的**单行摘要**（截断过），
#    以前这里写了 `if ($headline) { $headline } else { $title }`，于是
#    正文框里永远只有一行文件名，用户看不到要写什么内容。
$box = New-Object System.Windows.Forms.TextBox
$box.Multiline  = $true
$box.ReadOnly   = $true
$box.ScrollBars = [System.Windows.Forms.ScrollBars]::Both
$box.WordWrap   = $false
$box.Font       = New-Object System.Drawing.Font('Consolas', 10)
$box.BackColor  = [System.Drawing.Color]::FromArgb(24, 25, 28)
$box.ForeColor  = [System.Drawing.Color]::FromArgb(220, 223, 228)
$box.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$box.Location   = New-Object System.Drawing.Point(24, 108)
# 有题的时候把正文框压矮一点，给答题行 + 难度行腾地方
$boxHeight = if ($quizText) { 176 } else { 258 }
$box.Size       = New-Object System.Drawing.Size(662, $boxHeight)
$box.Text       = if ($title) { $title } else { $headline }
$box.Select(0, 0) | Out-Null
$form.Controls.Add($box)

# ── 答题行（有题才出现）─────────────────────────────────────────────────
# 只在本地画题面；答案由调用方（lib/queue.mjs）判定，这里把原文写进 result.json 带回去。
# ⚠️ 答案永远不会出现在 payload 里 —— 这道题的作用是拦住「手一抖就放行」，不是密码。
$quizInput = $null
if ($quizText) {
  $quizTop = 108 + $boxHeight + 10

  # 难度统一用白色标出来（$gradeColor 在文件头部定义）。
  $labelQuiz = New-Object System.Windows.Forms.Label
  $labelQuiz.Text      = "$quizText ="
  $labelQuiz.Font      = New-Object System.Drawing.Font('Consolas', 12, [System.Drawing.FontStyle]::Bold)
  $labelQuiz.ForeColor = $gradeColor
  $labelQuiz.AutoSize  = $true
  $labelQuiz.Location  = New-Object System.Drawing.Point(24, ($quizTop + 7))
  $form.Controls.Add($labelQuiz)

  $quizInput = New-Object System.Windows.Forms.TextBox
  $quizInput.Font        = New-Object System.Drawing.Font('Consolas', 12, [System.Drawing.FontStyle]::Bold)
  $quizInput.Size        = New-Object System.Drawing.Size(120, 30)
  $quizInput.Location    = New-Object System.Drawing.Point(($labelQuiz.Right + 12), $quizTop)
  $quizInput.BackColor   = [System.Drawing.Color]::FromArgb(24, 25, 28)
  $quizInput.ForeColor   = [System.Drawing.Color]::White
  $quizInput.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
  $form.Controls.Add($quizInput)

  # 没话要说就不挂 label —— 常驻的「算对了才能允许；拒绝不用算」已按用户要求删掉。
  $labelQuizNote = New-Object System.Windows.Forms.Label
  $labelQuizNote.Text      = [string]$quizNote
  $labelQuizNote.ForeColor = [System.Drawing.Color]::FromArgb(154, 160, 166)
  $labelQuizNote.AutoSize  = $true
  $labelQuizNote.Location  = New-Object System.Drawing.Point(($quizInput.Right + 14), ($quizTop + 7))
  $form.Controls.Add($labelQuizNote)

  # 这道题属于哪一档、标的是什么推理等级 —— 紧接着题面显示，一眼看得出难度
  if ($quizEffort) {
    $labelQuizEffort = New-Object System.Windows.Forms.Label
    $labelQuizEffort.Text      = "推理等级 $quizEffort"
    $labelQuizEffort.Font      = New-Object System.Drawing.Font('Microsoft YaHei UI', 9, [System.Drawing.FontStyle]::Bold)
    $labelQuizEffort.ForeColor = $gradeColor
    $labelQuizEffort.AutoSize  = $true
    $labelQuizEffort.Location  = New-Object System.Drawing.Point(($labelQuizNote.Right + 14), ($quizTop + 8))
    $form.Controls.Add($labelQuizEffort)
  }
}

# 提示行（工作目录 / 会话 / 倒计时）
$infoParts = @()
if ($workspace) { $infoParts += "目录 $workspace" }
if ($session) { $infoParts += "会话 $session" }
if ($hint) { $infoParts += $hint }
$labelInfo = New-Object System.Windows.Forms.Label
$labelInfo.Text      = ($infoParts -join '　·　')
$labelInfo.ForeColor = [System.Drawing.Color]::FromArgb(154, 160, 166)
$labelInfo.AutoSize  = $false
$labelInfo.AutoEllipsis = $true
$labelInfo.Width     = 662
$labelInfo.Height    = 22
$labelInfo.Location  = New-Object System.Drawing.Point(24, 372)
$form.Controls.Add($labelInfo)

$labelClock = New-Object System.Windows.Forms.Label
$labelClock.Text      = ''
$labelClock.ForeColor = [System.Drawing.Color]::FromArgb(255, 138, 128)
$labelClock.AutoSize  = $true
$labelClock.Location  = New-Object System.Drawing.Point(24, 400)
$form.Controls.Add($labelClock)

# 按钮
$btnDeny = New-Object System.Windows.Forms.Button
$btnDeny.Text         = '拒绝 (N / Esc)'
$btnDeny.Size         = New-Object System.Drawing.Size(150, 40)
$btnDeny.Location     = New-Object System.Drawing.Point(386, 430)
$btnDeny.DialogResult = [System.Windows.Forms.DialogResult]::No
$btnDeny.BackColor    = [System.Drawing.Color]::FromArgb(60, 62, 68)
$btnDeny.ForeColor    = [System.Drawing.Color]::White
$btnDeny.FlatStyle    = [System.Windows.Forms.FlatStyle]::Flat
$form.Controls.Add($btnDeny)

$btnAllow = New-Object System.Windows.Forms.Button
$btnAllow.Text         = '允许运行 (Y / Enter)'
$btnAllow.Size         = New-Object System.Drawing.Size(170, 40)
$btnAllow.Location     = New-Object System.Drawing.Point(546, 430)
$btnAllow.BackColor    = $accent
$btnAllow.ForeColor    = [System.Drawing.Color]::FromArgb(28, 28, 28)
$btnAllow.FlatStyle    = [System.Windows.Forms.FlatStyle]::Flat
$form.Controls.Add($btnAllow)

if ($quizText) {
  # 有题时「允许」不能靠 DialogResult 直接关窗 —— 先确认答过了再关，
  # 否则手一抖点下去就放行了，这道题就白出了。
  # ⚠️ 关窗时必须直接写 $form.DialogResult：WinForms 的 Button.OnClick 会
  #    **先**把 button.DialogResult 抄到 form.DialogResult，**再**调 Click 处理器，
  #    所以在处理器里改 $btnAllow.DialogResult 是没用的 —— form.DialogResult
  #    还停在 None，Close() 之后 ShowDialog 返回 Cancel，等于悄悄按了「拒绝」。
  $btnAllow.DialogResult = [System.Windows.Forms.DialogResult]::None
  $btnAllow.Add_Click({
    if ([string]::IsNullOrWhiteSpace($quizInput.Text)) {
      $labelClock.Text = '先把这道题算出来才能允许'
      $quizInput.Focus() | Out-Null
      return
    }
    $form.DialogResult = [System.Windows.Forms.DialogResult]::Yes
    $form.Close()
  })
} else {
  $btnAllow.DialogResult = [System.Windows.Forms.DialogResult]::Yes
}

# ── 换难度行（有题 + 有年级表才出现）────────────────────────────────────
# 原生窗口跟宿主是两个进程，中途换题没法「就地刷新」—— 所以这里换档时把选择写进
# result.json，用退出码 8 表示「不结案，请换一题」。宿主收到 8 会调 queue.requiz()
# 换题后再弹一个新窗口出来。多一次开窗，但状态永远是真的（题面、答案、判定都在宿主）。
$gradeBox = $null
if ($quizText -and $grades.Count -gt 0) {
  $gradeTop = 108 + $boxHeight + 10 + 34

  $labelGrade = New-Object System.Windows.Forms.Label
  $labelGrade.Text      = '换一档难度'
  $labelGrade.ForeColor = [System.Drawing.Color]::FromArgb(154, 160, 166)
  $labelGrade.AutoSize  = $true
  $labelGrade.Location  = New-Object System.Drawing.Point(24, ($gradeTop + 6))
  $form.Controls.Add($labelGrade)

  $gradeBox = New-Object System.Windows.Forms.ComboBox
  $gradeBox.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList
  $gradeBox.Font          = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
  $gradeBox.Size          = New-Object System.Drawing.Size(360, 26)
  $gradeBox.Location      = New-Object System.Drawing.Point(($labelGrade.Right + 12), $gradeTop)
  $gradeBox.BackColor     = [System.Drawing.Color]::FromArgb(24, 25, 28)
  $gradeBox.ForeColor     = $gradeColor
  $gradeBox.FlatStyle     = [System.Windows.Forms.FlatStyle]::Flat
  # 下拉列表的弹出部分是系统自己画的 —— BackColor 管不到它，FlatStyle 也管不到，
  # 深色主题下就是白底白字，整列看不见（踩过一次，用户截图里只剩蓝色高亮那一行）。
  # 只能开 OwnerDraw 自己画：底刷黑、字刷白，选中行用稍亮的灰。
  $gradeBox.DrawMode   = [System.Windows.Forms.DrawMode]::OwnerDrawFixed
  $gradeBox.ItemHeight = 22
  $drawGradeItem = {
    param($sender, $e)
    if ($e.Index -lt 0 -or $e.Index -ge $sender.Items.Count) { return }
    $selected = ($e.State -band [System.Windows.Forms.DrawItemState]::Selected) -ne 0
    $backColor = if ($selected) {
      [System.Drawing.Color]::FromArgb(54, 58, 66)
    } else {
      [System.Drawing.Color]::FromArgb(18, 19, 22)
    }
    $brush = New-Object System.Drawing.SolidBrush($backColor)
    $e.Graphics.FillRectangle($brush, $e.Bounds)
    $brush.Dispose()
    $flags = [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::SingleLine
    [System.Windows.Forms.TextRenderer]::DrawText(
      $e.Graphics, [string]$sender.Items[$e.Index], $sender.Font, $e.Bounds,
      [System.Drawing.Color]::White, $flags)
  }
  # 注意是 Add_DrawItem（PowerShell 的事件绑定写法），
  # 写成 $gradeBox.DrawItem.Add(...) 会报「不能对 Null 值表达式调用方法」。
  $gradeBox.Add_DrawItem($drawGradeItem)
  $selectedIndex = 0
  for ($i = 0; $i -lt $grades.Count; $i++) {
    $item = $grades[$i]
    # 每一档后面标出它对应的推理等级，方便挑「我今天想用多高的等级」
    $tagText = "$($item.label) · $($item.detail) → $($item.effort)"
    [void]$gradeBox.Items.Add($tagText)
    if ([string]$item.id -eq $quizLevel) { $selectedIndex = $i }
  }
  # 逐项染色要自己 OwnerDraw，不值当；这里只把「当前这档」染成它的颜色。
  $gradeBox.SelectedIndex = $selectedIndex
  $form.Controls.Add($gradeBox)

  # 选好档之后点这个按钮才换 —— 不能选中即关窗，否则手滑选错就没法改了。
  $btnGrade = New-Object System.Windows.Forms.Button
  $btnGrade.Text      = '换这一档'
  $btnGrade.Size      = New-Object System.Drawing.Size(96, 26)
  $btnGrade.Location  = New-Object System.Drawing.Point(($gradeBox.Right + 12), $gradeTop)
  $btnGrade.BackColor = [System.Drawing.Color]::FromArgb(60, 62, 68)
  $btnGrade.ForeColor = [System.Drawing.Color]::White
  $btnGrade.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $btnGrade.FlatAppearance.BorderSize = 0
  $form.Controls.Add($btnGrade)

  # 下拉框右边实时显示「选中的这档对应什么推理等级」
  $labelGradeEffort = New-Object System.Windows.Forms.Label
  $labelGradeEffort.AutoSize  = $true
  $labelGradeEffort.Font      = New-Object System.Drawing.Font('Microsoft YaHei UI', 9, [System.Drawing.FontStyle]::Bold)
  $labelGradeEffort.ForeColor = $gradeColor
  $labelGradeEffort.Location  = New-Object System.Drawing.Point(($btnGrade.Right + 12), ($gradeTop + 6))
  $labelGradeEffort.Text      = ''
  $form.Controls.Add($labelGradeEffort)

  $syncEffort = {
    if ($null -eq $gradeBox -or $gradeBox.SelectedIndex -lt 0 -or $gradeBox.SelectedIndex -ge $grades.Count) { return }
    $pick = $grades[$gradeBox.SelectedIndex]
    $labelGradeEffort.Text = "推理等级 $($pick.effort)"
  }
  $gradeBox.Add_SelectedIndexChanged($syncEffort)
  & $syncEffort

  # 只给自检用的确定性钩子：设了 DSH_CONFIRM_TEST_GRADE 就自动选中它并「点」一下按钮。
  # 探针没法靠 SendKeys 稳定走到下拉框（Tab 顺序一改就全歪，实测会选成别的年级），
  # 而这条链路又必须能回归 —— 所以留一个显式开关，正常运行时它什么都不做。
  if ($env:DSH_CONFIRM_TEST_GRADE) {
    $form.Add_Shown({
      $want = [string]$env:DSH_CONFIRM_TEST_GRADE
      for ($i = 0; $i -lt $grades.Count; $i++) {
        if ([string]$grades[$i].id -eq $want) { $gradeBox.SelectedIndex = $i; break }
      }
      Dbg "测试钩子：选中 $want → SelectedIndex=$($gradeBox.SelectedIndex)"
      $btnGrade.PerformClick()
    })
  }

  $btnGrade.Add_Click({
    Dbg "btnGrade 被点了 SelectedIndex=$($gradeBox.SelectedIndex)"
    if ($gradeBox.SelectedIndex -lt 0 -or $gradeBox.SelectedIndex -ge $grades.Count) { return }
    $target = [string]$grades[$gradeBox.SelectedIndex].id
    if (-not $target -or $target -eq $quizLevel) {
      $labelClock.Text = '已经是这一档了'
      return
    }
    # 写换档请求，用退出码 8 告诉宿主「不结案，换一题再弹」
    if ($env:DSH_CONFIRM_RESULT) {
      $swap = [ordered]@{ requiz = $target }
      try {
        [System.IO.File]::WriteAllText(
          $env:DSH_CONFIRM_RESULT,
          ($swap | ConvertTo-Json -Compress),
          (New-Object System.Text.UTF8Encoding($false))
        )
        Dbg "已写入换档请求 $target"
      } catch {
        Dbg "写换档请求失败：$($_.Exception.Message)"
      }
    }
    $form.DialogResult = [System.Windows.Forms.DialogResult]::None
    $form.Close()
  })
}

# 在答题框里按回车 = 交卷（不能让它落到 AcceptButton 上变成「拒绝」）
if ($quizInput) {
  $quizInput.Add_KeyDown({
    param($sender, $event)
    if ($event.KeyCode -eq [System.Windows.Forms.Keys]::Return) {
      $event.Handled = $true
      $btnAllow.PerformClick()
    }
  })
  # 只收数字和算式符号：按到字母（比如想用 Y 快捷键）不会污染答案
  $quizInput.Add_KeyPress({
    param($sender, $event)
    if ($event.KeyChar -notmatch '^[0-9+\-*/().,\s]$' -and -not [char]::IsControl($event.KeyChar)) {
      $event.Handled = $true
    }
  })
  $quizInput.Select() | Out-Null
}

# 默认落在「拒绝」上：手快连按回车不会误批。
# ⚠️ 有题时两个都要清掉 —— AcceptButton / CancelButton 都在 ProcessDialogKey 里
#    处理（KeyPreview 的 KeyDown 拦不住），实测回车会直接变成 DialogResult.Cancel
#    并关掉窗口，也就是「交卷」被悄悄换成了「拒绝」。清掉后回车 / Esc 交给下面的
#    表单 KeyDown 自己处理。
$form.AcceptButton = if ($quizInput) { $null } else { $btnDeny }
$form.CancelButton = if ($quizInput) { $null } else { $btnDeny }
if (-not $quizInput) { $btnDeny.Select() | Out-Null }

# 键盘：没有题时 Y 允许 / N 拒绝。
# ⚠️ 有题的时候不要给字母快捷键 —— 实测按 Y 会被当成字符敲进答题框
#    （KeyDown 里改焦点之后，随后的 KeyPress 就落到新控件上了），
#    于是答案变成 "y12" 被判定为错。有题时只留 Esc = 不放行。
$form.KeyPreview = $true
$form.Add_KeyDown({
  param($sender, $event)
  if ($quizInput) {
    if ($event.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
      $btnDeny.PerformClick()
      $event.Handled = $true
    } elseif ($event.KeyCode -eq [System.Windows.Forms.Keys]::Return) {
      # 有题时回车 = 交卷（AcceptButton 已清掉，不会跑偏）
      $btnAllow.PerformClick()
      $event.Handled = $true
      $event.SuppressKeyPress = $true
    }
    return
  }
  if ($event.KeyCode -eq [System.Windows.Forms.Keys]::Y) {
    $btnAllow.PerformClick()
    $event.Handled = $true
  } elseif ($event.KeyCode -eq [System.Windows.Forms.Keys]::N) {
    $btnDeny.PerformClick()
    $event.Handled = $true
  }
})

# 提示音 + 抢焦点（在后台终端里跑的时候，用户得先被叫过来）
$form.Add_Shown({
  try { [System.Media.SystemSounds]::Exclamation.Play() } catch { }
  try {
    # ⚠️ 手动居中：`FormStartPosition::CenterScreen` 在多显示器 / 高 DPI 下
    #    经常算歪，实测会跑到屏幕右上角去。这里按**当前鼠标所在屏幕**的
    #    工作区自己算一次，保证永远落在用户正在看的那块屏幕正中间。
    $screen = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position)
    if (-not $screen) { $screen = [System.Windows.Forms.Screen]::PrimaryScreen }
    $area = $screen.WorkingArea
    $form.Left = $area.Left + [int](($area.Width - $form.Width) / 2)
    $form.Top  = $area.Top + [int](($area.Height - $form.Height) / 2)
    $form.Activate()
    $form.BringToFront()
    $form.TopMost = $true
    # 有题就把光标直接放进答题框 —— 一开口就能敲数字，不用先去点它
    if ($quizInput) { $quizInput.Focus() | Out-Null }
  } catch { }
})

# 倒计时
$script:left = $timeout
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
if ($timeout -gt 0) {
  $labelClock.Text = "还有 $($timeout) 秒自动拒绝"
  $timer.Add_Tick({
    $script:left--
    if ($script:left -le 0) {
      $timer.Stop()
      $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
      $form.Close()
      return
    }
    $labelClock.Text = "还有 $($script:left) 秒自动拒绝"
  })
  $timer.Start()
}

$result = $form.ShowDialog()

$timer.Stop()
Dbg "ShowDialog 返回 $result"

# 把答案原样交给调用方校验 —— 自己对错不在这里判断（题面/答案分离，前端改不了判定）
if ($result -eq [System.Windows.Forms.DialogResult]::Yes -and $quizId -and $env:DSH_CONFIRM_RESULT) {
  try {
    $proof = @{
      quizId     = $quizId
      quizAnswer = if ($quizInput) { [string]$quizInput.Text } else { '' }
    }
    $proofJson = $proof | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($env:DSH_CONFIRM_RESULT, $proofJson, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

$form.Dispose()

# 换难度：脚本在 result.json 里写了 {requiz: 年级}，用退出码 8 告诉宿主
# 「这次不算数，换一道那个年级的题再弹一次」。宿主收到 8 会调 queue.requiz()。
$requizRequest = ''
if ($env:DSH_CONFIRM_RESULT -and (Test-Path -LiteralPath $env:DSH_CONFIRM_RESULT)) {
  try {
    $raw = [System.IO.File]::ReadAllText($env:DSH_CONFIRM_RESULT) -replace '^\uFEFF', ''
    Dbg "result.json 内容：$raw"
    if ($raw) {
      $parsed = $raw | ConvertFrom-Json
      if ($parsed.requiz) { $requizRequest = [string]$parsed.requiz }
    }
  } catch {
    Dbg "读 result.json 失败：$($_.Exception.Message)"
  }
}
Dbg "requizRequest=$requizRequest result=$result"

switch ($result) {
  ([System.Windows.Forms.DialogResult]::Yes) { exit 6 }
  ([System.Windows.Forms.DialogResult]::No) { exit 7 }
  default {
    if ($requizRequest) { exit 8 }
    exit 7
  }
}
