use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    AppHandle,
};

use super::language_label;

pub(super) fn install(app: &AppHandle, chinese: bool) -> tauri::Result<()> {
    let label = |en, zh| language_label(chinese, en, zh);
    let item = |id, name, key| {
        MenuItemBuilder::with_id(id, name)
            .accelerator(key)
            .build(app)
    };
    let application = SubmenuBuilder::new(app, "typo")
        .hide_with_text(label("Hide typo", "隐藏 typo"))
        .hide_others_with_text(label("Hide Others", "隐藏其他应用"))
        .show_all_with_text(label("Show All", "显示全部"))
        .separator()
        .item(&item(
            "quit",
            label("Quit typo", "退出 typo"),
            "CmdOrCtrl+Q",
        )?)
        .build()?;
    let file = SubmenuBuilder::new(app, label("File", "文件"))
        .items(&[
            &item("new", label("New", "新建"), "CmdOrCtrl+N")?,
            &item("open", label("Open…", "打开…"), "CmdOrCtrl+O")?,
            &item(
                "open-folder",
                label("Open Folder…", "打开文件夹…"),
                "CmdOrCtrl+Shift+O",
            )?,
        ])
        .separator()
        .items(&[
            &item("close-tab", label("Close Tab", "关闭标签页"), "CmdOrCtrl+W")?,
            &item("save", label("Save", "保存"), "CmdOrCtrl+S")?,
            &item("save-as", label("Save As…", "另存为…"), "CmdOrCtrl+Shift+S")?,
        ])
        .build()?;
    let edit = SubmenuBuilder::new(app, label("Edit", "编辑"))
        .undo_with_text(label("Undo", "撤销"))
        .redo_with_text(label("Redo", "重做"))
        .separator()
        .cut_with_text(label("Cut", "剪切"))
        .copy_with_text(label("Copy", "复制"))
        .paste_with_text(label("Paste", "粘贴"))
        .select_all_with_text(label("Select All", "全选"))
        .separator()
        .item(&item("find", label("Find", "查找"), "CmdOrCtrl+F")?)
        .build()?;
    let view = SubmenuBuilder::new(app, label("View", "视图"))
        .items(&[
            &item("edit", label("Source", "源码"), "CmdOrCtrl+1")?,
            &item("preview", label("Preview", "预览"), "CmdOrCtrl+2")?,
            &item(
                "split",
                label("Source + Preview", "源码与预览"),
                "CmdOrCtrl+3",
            )?,
        ])
        .separator()
        .text("split-left", label("Preview to the Left", "左侧预览"))
        .items(&[
            &item(
                "split-right",
                label("Preview to the Right", "右侧预览"),
                "CmdOrCtrl+Alt+2",
            )?,
            &item(
                "split-down",
                label("Preview Below", "下方预览"),
                "CmdOrCtrl+Alt+3",
            )?,
        ])
        .text("split-up", label("Preview Above", "上方预览"))
        .separator()
        .items(&[
            &item(
                "split-files-right",
                label("Split Files Right", "左右分屏文件"),
                "CmdOrCtrl+Shift+2",
            )?,
            &item(
                "split-files-down",
                label("Split Files Down", "上下分屏文件"),
                "CmdOrCtrl+Shift+3",
            )?,
        ])
        .separator()
        .text("theme-system", label("System Appearance", "跟随系统"))
        .text("theme-light", label("Light Appearance", "浅色"))
        .text("theme-dark", label("Dark Appearance", "深色"))
        .build()?;

    app.set_menu(
        MenuBuilder::new(app)
            .items(&[&application, &file, &edit, &view])
            .build()?,
    )?;
    Ok(())
}
