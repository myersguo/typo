export type Locale = 'en' | 'zh'
export type Language = Locale | 'system'

export function resolveLanguage(language: Language, system = navigator.language): Locale {
  if (language !== 'system') return language
  return /^zh(?:-|$)/i.test(system) ? 'zh' : 'en'
}

const chinese = {
  Edit: '编辑', Preview: '预览', Split: '分栏',
  'Document view': '当前文档视图', 'Preview layout': '源码和预览分栏',
  'Source & preview': '源码和预览', 'Edit on left': '编辑在左', 'Edit on right': '编辑在右',
  'Edit on top': '编辑在上', 'Edit on bottom': '编辑在下',
  'Sync scrolling': '同步滚动', 'Scroll linked': '同步滚动', 'Scroll independent': '独立滚动',
  'Split files': '多文件分屏', 'Split Right': '向右分屏', 'Split Down': '向下分屏',
  'Merge panes': '合并分屏', 'File panes': '文件分屏', 'Resize file panes': '调整文件分屏大小',
  'Move to other pane': '移到另一窗格', 'Open in other pane': '在另一窗格打开',
  'First pane': '第一窗格', 'Second pane': '第二窗格', 'Switch to this pane': '切换到此窗格',
  'No file in this pane': '此窗格尚无文件', 'Open a file here': '在此窗格打开文件',
  'Close tab': '关闭标签页', 'Open tabs': '已打开的标签页', 'New tab': '新建标签页',
  'New document': '新建文档', 'Open file': '打开文件', 'Open folder': '打开文件夹',
  'Copy Path': '复制路径', 'Copy Relative Path': '复制相对路径',
  'Open another folder': '打开其他文件夹', 'Toggle sidebar': '切换侧栏',
  'Document navigation': '文档导航', 'Navigation views': '导航视图', Files: '文件', Outline: '大纲',
  'Headings appear here as you write.': '文档标题会显示在这里。',
  'There are no headings in this file.': '此文件没有标题。',
  'Reading folder…': '正在读取文件夹…', 'This folder is empty.': '此文件夹为空。',
  'Save document': '保存文档', 'Save changes?': '保存修改吗？', 'Save a copy': '另存副本', Save: '保存',
  'Save As…': '另存为…', Find: '查找', Settings: '设置', Appearance: '外观', Language: '语言',
  'Auto Save': '自动保存', Off: '关闭', 'After delay (1 second)': '延时保存（1 秒）',
  'On editor focus change': '离开编辑器时保存', 'On window focus change': '切出窗口时保存',
  'Follow system': '跟随系统', Light: '浅色', Dark: '深色',
  'New File…': '新建文件…', 'New Folder…': '新建文件夹…', 'Rename…': '重命名…',
  'New File': '新建文件', 'New Folder': '新建文件夹', Rename: '重命名', Create: '创建',
  Name: '名称', 'Folder actions': '文件夹操作', 'Untitled folder': '未命名文件夹',
  'An item with that name already exists.': '已存在同名文件或文件夹。',
  'Enter a valid file or folder name.': '请输入有效的文件或文件夹名称。',
  'Close this tab?': '关闭此标签页吗？', 'Discard changes': '放弃修改', Cancel: '取消',
  'Reload from disk': '从磁盘重新载入', 'Reload from disk?': '从磁盘重新载入吗？',
  'Reloading discards the unsaved edits in this tab.': '重新载入会放弃此标签页未保存的修改。',
  'This file changed on disk.': '此文件已在磁盘上发生变化。',
  'A conflicting version was saved for recovery.': '另一个版本已保存以供恢复。',
  'Renamed. A recovery draft may still show the previous name.': '已重命名，部分恢复草稿可能仍显示旧名称。',
  'The document changed while reloading. Your edits are still open.': '重新载入时文档有新修改，已保留你的编辑。',
  'Your latest edits are still in this tab.': '此标签页仍有未保存的修改。',
  'Dismiss file change': '关闭文件变化提示', 'Dismiss message': '关闭提示',
  'Saving…': '正在保存…', 'Unsaved changes': '未保存的修改', 'Saved locally': '已保存到本地',
  Untitled: '未命名', 'Local files': '本地文件', 'Recover drafts': '恢复草稿',
  'Save the document first?': '先保存文档吗？', 'The image is stored next to its Markdown file.': '图片将保存在 Markdown 文档旁的资源目录。',
  'Insert local image': '插入本地图片', 'Choose a PNG or JPEG image to insert.': '请选择 PNG 或 JPEG 图片。',
  'Your local Markdown editor.': '本地 Markdown 编辑器', 'Plain text': '纯文本', 'Open a file to start writing.': '打开文件即可开始编辑。',
  'The operation could not be completed.': '未能完成操作。', 'Open in system app': '用系统应用打开',
  'Settings menu': '设置菜单', 'Show or resize window': '缩放窗口',
  'Save all changes before quitting?': '退出前保存所有修改吗？',
  'More than one tab has unsaved edits.': '多个标签页有未保存的修改。',
  'Save all': '全部保存', 'Discard all': '全部放弃',
} as const

export type Message = keyof typeof chinese

export function translate(locale: Locale, message: Message): string {
  return locale === 'zh' ? chinese[message] : message
}
