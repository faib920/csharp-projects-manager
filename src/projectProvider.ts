import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectItem } from './projectItem';

export class ProjectProvider implements vscode.TreeDataProvider<ProjectItem> {
  private _onDidChangeTreeData: vscode.EventEmitter<ProjectItem | undefined | void> = new vscode.EventEmitter<ProjectItem | undefined | void>();
  readonly onDidChangeTreeData: vscode.Event<ProjectItem | undefined | void> = this._onDidChangeTreeData.event;

  private allProjects: ProjectItem[] = [];
  private filteredProjects: ProjectItem[] = [];
  private checkedState: Map<string, boolean> = new Map();
  private filterText: string = '';
  /** "只显示勾选项目"开关（内存态，不写配置文件） */
  private showCheckedOnly = false;

  constructor(
    private workspaceRoot: string,
    private context: vscode.ExtensionContext,
    /** 预扫描的 csproj 文件列表（由 extension.ts 传入复用，避免二次全量扫描）；不传则自行扫描 */
    preloadedCsprojFiles?: string[]
  ) {
    this.loadCheckedState();
    this.loadAllProjects(preloadedCsprojFiles);
    this.applyFilter();
  }

  private loadCheckedState() {
    const saved = this.context.workspaceState.get<{ [path: string]: boolean }>('checkedState');
    if (saved) {
      for (const [key, value] of Object.entries(saved)) {
        this.checkedState.set(key, value);
      }
    }
  }

  private saveCheckedState() {
    const obj: { [path: string]: boolean } = {};
    this.checkedState.forEach((value, key) => {
      obj[key] = value;
    });
    this.context.workspaceState.update('checkedState', obj);
  }

  private loadAllProjects(preloadedCsprojFiles?: string[]) {
    this.allProjects = [];
    if (!this.workspaceRoot) return;
    const csprojFiles = preloadedCsprojFiles ?? this.findCsprojFiles(this.workspaceRoot);
    // 配置项“加载主要配置文件”：关闭时不探测、全部不可展开
    const configFilesEnabled = this.isConfigFilesEnabled();
    for (const file of csprojFiles) {
      const relativePath = path.relative(this.workspaceRoot, file);
      const item = new ProjectItem(
        path.basename(file),
        file,
        configFilesEnabled && this.hasConfigFiles(file)
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None
      );
      item.description = relativePath;
      item.tooltip = file;
      item.checked = this.checkedState.get(file) || false;
      item.contextValue = 'project';
      (item as any).projectPath = file;
      item.command = {
        command: 'csharp-projects-manager.toggleCheck',
        title: 'Toggle Check',
        arguments: [item]
      };
      this.allProjects.push(item);
    }
  }

  private findCsprojFiles(dir: string): string[] {
    let results: string[] = [];
    try {
      const list = fs.readdirSync(dir, { withFileTypes: true });
      for (const dirent of list) {
        const fullPath = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          if (['node_modules', '.git', 'bin', 'obj', 'packages'].includes(dirent.name)) {
            continue;
          }
          results = results.concat(this.findCsprojFiles(fullPath));
        } else if (dirent.isFile() && dirent.name.endsWith('.csproj')) {
          results.push(fullPath);
        }
      }
    } catch (err) { /* ignore */ }
    return results;
  }

  /** 轻量探测项目目录是否存在配置文件（appsettings*.json / Properties/launchSettings.json），仅启动时调用 */
  private hasConfigFiles(projectPath: string): boolean {
    const projectDir = path.dirname(projectPath);
    try {
      const list = fs.readdirSync(projectDir, { withFileTypes: true });
      for (const dirent of list) {
        if (dirent.isFile() && /^appsettings.*\.json$/i.test(dirent.name)) {
          return true;
        }
      }
      const propsList = fs.readdirSync(path.join(projectDir, 'Properties'), { withFileTypes: true });
      for (const dirent of propsList) {
        if (dirent.isFile() && dirent.name.toLowerCase() === 'launchsettings.json') {
          return true;
        }
      }
    } catch (err) { /* ignore */ }
    return false;
  }

  /** 惰性构建项目目录下的配置文件子节点（展开时调用，不缓存、不监听） */
  private findConfigFiles(projectPath: string): ProjectItem[] {
    const projectDir = path.dirname(projectPath);
    const children: ProjectItem[] = [];
    try {
      const list = fs.readdirSync(projectDir, { withFileTypes: true });
      for (const dirent of list) {
        if (dirent.isFile() && /^appsettings.*\.json$/i.test(dirent.name)) {
          const filePath = path.join(projectDir, dirent.name);
          const item = new ProjectItem(dirent.name, filePath, vscode.TreeItemCollapsibleState.None);
          item.contextValue = 'configFile';
          item.description = undefined; // 清掉 ProjectItem 默认的完整路径描述
          item.command = {
            command: 'vscode.open',
            title: 'Open File',
            arguments: [vscode.Uri.file(filePath)]
          };
          children.push(item);
        }
      }
      const propsList = fs.readdirSync(path.join(projectDir, 'Properties'), { withFileTypes: true });
      for (const dirent of propsList) {
        if (dirent.isFile() && dirent.name.toLowerCase() === 'launchsettings.json') {
          const filePath = path.join(projectDir, 'Properties', dirent.name);
          const item = new ProjectItem(dirent.name, filePath, vscode.TreeItemCollapsibleState.None);
          item.contextValue = 'configFile';
          item.description = 'Properties';
          item.command = {
            command: 'vscode.open',
            title: 'Open File',
            arguments: [vscode.Uri.file(filePath)]
          };
          children.push(item);
        }
      }
    } catch (err) { /* ignore */ }
    // appsettings.json 精确匹配排最前（字节序下 'j' > 'D'，变体会反超，需特判）；其余按文件名排序，launchSettings.json 自然排最后
    return children.sort((a, b) => {
      if (a.label.toLowerCase() === 'appsettings.json' && b.label.toLowerCase() !== 'appsettings.json') return -1;
      if (b.label.toLowerCase() === 'appsettings.json' && a.label.toLowerCase() !== 'appsettings.json') return 1;
      return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
    });
  }

  /** 配置项“加载主要配置文件”开关（默认开启） */
  private isConfigFilesEnabled(): boolean {
    return vscode.workspace.getConfiguration('csharpProjectsManager').get<boolean>('loadMainConfigFiles', true);
  }

  private getRegexFromConfig(): RegExp | null {
    const config = vscode.workspace.getConfiguration('csharpProjectsManager');
    const regexStr = config.get<string>('filterRegex', '');
    if (!regexStr) return null;
    try {
      return new RegExp(regexStr, 'i');
    } catch (e) {
      vscode.window.showErrorMessage(`Invalid regex in csharpProjectsManager.filterRegex: ${regexStr}`);
      return null;
    }
  }

  private applyFilter() {
    const regex = this.getRegexFromConfig();
    const search = this.filterText.toLowerCase().trim();
    // "只显示勾选项目"为内存状态（不写配置文件），由右键菜单命令设置
    const showCheckedOnly = this.showCheckedOnly;
    // 无任何勾选项目时显示全部：避免列表为空导致右键菜单不可达（无法关闭"只显示勾选"开关）
    const hasChecked = this.allProjects.some(p => p.checked);

    this.filteredProjects = this.allProjects.filter(item => {
      if (showCheckedOnly && hasChecked && !item.checked) return false;
      if (regex) {
        const fileName = item.label;
        const relativePath = (item.description ? String(item.description) : '');
        const fullPath = item.filePath;
        const match = regex.test(fileName) || regex.test(relativePath) || regex.test(fullPath);
        if (!match) return false;
      }
      if (search) {
        const fileName = item.label.toLowerCase();
        const relativePath = (item.description ? String(item.description) : '').toLowerCase();
        const fullPath = item.filePath.toLowerCase();
        if (!fileName.includes(search) && !relativePath.includes(search) && !fullPath.includes(search)) {
          return false;
        }
      }
      return true;
    });
  }

  getTreeItem(element: ProjectItem): vscode.TreeItem {
    if (element.contextValue === 'configFile') {
      // 配置文件子节点：文件图标，不参与勾选圆圈
      element.iconPath = new vscode.ThemeIcon('file-code');
      return element;
    }
    if (element.checked) {
      // 勾选状态：绿色对勾（ThemeColor 随主题自动适配深浅色）
      element.iconPath = new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.green'));
    } else {
      element.iconPath = new vscode.ThemeIcon('circle-outline');
    }
    return element;
  }

  getChildren(element?: ProjectItem): Thenable<ProjectItem[]> {
    if (element) {
      // 展开项目节点：惰性扫描其目录下的配置文件（配置关闭时防御性返回空）
      if (!this.isConfigFilesEnabled()) return Promise.resolve([]);
      const filePath = (element as any).projectPath || element.filePath;
      if (!filePath) return Promise.resolve([]);
      return Promise.resolve(this.findConfigFiles(filePath));
    } else {
      return Promise.resolve(this.filteredProjects);
    }
  }

  toggleCheck(item: ProjectItem) {
    const contextValue = item.contextValue || '';
    if (contextValue !== 'project' && contextValue !== 'projectCheckedOnly') return;
    const filePath = (item as any).projectPath || item.filePath;
    if (!filePath) return;
    const current = this.checkedState.get(filePath) || false;
    this.checkedState.set(filePath, !current);
    this.saveCheckedState();
    const found = this.allProjects.find(p => (p as any).projectPath === filePath);
    if (found) found.checked = !current;
    const foundFiltered = this.filteredProjects.find(p => (p as any).projectPath === filePath);
    if (foundFiltered) foundFiltered.checked = !current;
    this.applyFilter(); // 勾选状态变化后重新过滤（"只显示勾选项目"模式下立即生效）
    this._onDidChangeTreeData.fire();
  }

  // 🆕 全选
  public selectAll() {
    for (const item of this.allProjects) {
      const filePath = (item as any).projectPath || item.filePath;
      if (filePath) {
        this.checkedState.set(filePath, true);
        item.checked = true;
      }
    }
    for (const item of this.filteredProjects) {
      const filePath = (item as any).projectPath || item.filePath;
      if (filePath && this.checkedState.has(filePath)) {
        item.checked = true;
      }
    }
    this.saveCheckedState();
    this.applyFilter(); // 勾选状态变化后重新过滤
    this._onDidChangeTreeData.fire();
  }

  // 🆕 反选
  public invertSelection() {
    for (const item of this.allProjects) {
      const filePath = (item as any).projectPath || item.filePath;
      if (filePath) {
        const current = this.checkedState.get(filePath) || false;
        this.checkedState.set(filePath, !current);
        item.checked = !current;
      }
    }
    for (const item of this.filteredProjects) {
      const filePath = (item as any).projectPath || item.filePath;
      if (filePath && this.checkedState.has(filePath)) {
        item.checked = this.checkedState.get(filePath) || false;
      }
    }
    this.saveCheckedState();
    this.applyFilter(); // 勾选状态变化后重新过滤
    this._onDidChangeTreeData.fire();
  }

  getSelectedProjects(): ProjectItem[] {
    return this.allProjects.filter(p => p.checked);
  }

  setFilter(text: string) {
    this.filterText = text;
    this.applyFilter();
    this._onDidChangeTreeData.fire();
  }

  /** 仅重新应用过滤条件（如 filterRegex 配置变更），不重新遍历目录 */
  reapplyFilter() {
    this.applyFilter();
    this._onDidChangeTreeData.fire();
  }

  getFilterText(): string {
    return this.filterText;
  }

  /** 当前"只显示勾选项目"开关状态（内存态，不持久化） */
  getShowCheckedOnly(): boolean {
    return this.showCheckedOnly;
  }

  /** 设置"只显示勾选项目"开关并重新过滤（内存态，不写配置） */
  setShowCheckedOnly(show: boolean) {
    this.showCheckedOnly = show;
    // 同步所有树节点 contextValue，驱动右键菜单 viewItem 条件切换（不依赖 context key）
    const contextValue = show ? 'projectCheckedOnly' : 'project';
    for (const item of this.allProjects) {
      item.contextValue = contextValue;
    }
    this.applyFilter();
    this._onDidChangeTreeData.fire();
  }

  refresh() {
    this.loadCheckedState();
    this.loadAllProjects();
    this.applyFilter();
    this._onDidChangeTreeData.fire();
  }
}