import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectProvider } from './projectProvider';
import { ProjectItem } from './projectItem';

let projectProvider: ProjectProvider;

// 过滤输入框（单例：回车应用过滤后保持打开，Esc 关闭）
let filterInputBox: vscode.InputBox | undefined;

// 递归查找 TargetFramework，支持 props 文件
function findTargetFramework(projectPath: string, visited: Set<string> = new Set()): string | null {
  if (visited.has(projectPath)) {
    return null;
  }
  visited.add(projectPath);

  try {
    const content = fs.readFileSync(projectPath, 'utf8');

    const directMatch = content.match(/<TargetFramework>([^<]+)<\/TargetFramework>/);
    if (directMatch) {
      return directMatch[1];
    }

    const multiMatch = content.match(/<TargetFrameworks>([^<]+)<\/TargetFrameworks>/);
    if (multiMatch) {
      const frameworks = multiMatch[1].split(';').map(f => f.trim());
      return frameworks[0] || null;
    }

    const importRegex = /<Import\s+Project="([^"]+)"\s*\/?>/g;
    let importMatch;
    const projectDir = path.dirname(projectPath);

    while ((importMatch = importRegex.exec(content)) !== null) {
      let importPath = importMatch[1];
      
      if (importPath.includes('$(MSBuildThisFile)')) {
        importPath = importPath.replace(/\$\(MSBuildThisFile\)/g, '');
        importPath = path.join(projectDir, importPath);
      } else if (importPath.includes('$(MSBuildThisFileDirectory)')) {
        importPath = importPath.replace(/\$\(MSBuildThisFileDirectory\)/g, '');
        importPath = path.join(projectDir, importPath);
      } else if (importPath.includes('$(MSBuildProjectDirectory)')) {
        const projectRoot = path.dirname(projectPath);
        importPath = importPath.replace(/\$\(MSBuildProjectDirectory\)/g, projectRoot);
        importPath = path.join(projectDir, importPath);
      } else if (importPath.includes('$(MSBuildProjectExtension)')) {
        continue;
      } else if (importPath.startsWith('..') || !path.isAbsolute(importPath)) {
        importPath = path.resolve(projectDir, importPath);
      }

      if (importPath.includes('*')) {
        continue;
      }

      if (fs.existsSync(importPath)) {
        const result = findTargetFramework(importPath, visited);
        if (result) {
          return result;
        }
      }
    }

    // 逐级向上搜索 Directory.Build.props / Directory.Build.targets（与 MSBuild 行为一致，直到磁盘根目录）
    let dir = path.dirname(projectPath);
    while (true) {
      for (const name of ['Directory.Build.props', 'Directory.Build.targets']) {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate) && !visited.has(candidate)) {
          const result = findTargetFramework(candidate, visited);
          if (result) {
            return result;
          }
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    return null;
  } catch (e) {
    return null;
  }
}

// 查找 .csproj 文件
function findCsprojFiles(dir: string): string[] {
  let results: string[] = [];
  try {
    const list = fs.readdirSync(dir, { withFileTypes: true });
    for (const dirent of list) {
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        if (['node_modules', '.git', 'bin', 'obj', 'packages'].includes(dirent.name)) {
          continue;
        }
        results = results.concat(findCsprojFiles(fullPath));
      } else if (dirent.isFile() && dirent.name.endsWith('.csproj')) {
        results.push(fullPath);
      }
    }
  } catch (err) { /* ignore */ }
  return results;
}

// 检测是否为 Web 项目
function isWebProject(projectPath: string): boolean {
  try {
    const content = fs.readFileSync(projectPath, 'utf8');
    return content.includes('Microsoft.NET.Sdk.Web');
  } catch {
    return false;
  }
}

// 读取插件配置
function getPluginConfig() {
  const config = vscode.workspace.getConfiguration('csharpProjectsManager');
  return {
    configUpdateMode: config.get<string>('configUpdateMode', 'incremental'),
    consoleType: config.get<string>('consoleType', 'internalConsole'),
    buildTaskType: config.get<string>('buildTaskType', 'shell'),
    buildTaskProblemMatcher: config.get<string>('buildTaskProblemMatcher', '$msCompile'),
    autoOpenBrowser: config.get<boolean>('autoOpenBrowser', true),
    launchStopAtEntry: config.get<boolean>('launchStopAtEntry', false),
    additionalLaunchArgs: config.get<string>('additionalLaunchArgs', ''),
    additionalBuildArgs: config.get<string>('additionalBuildArgs', ''),
    // 目标框架：留空=自动检测，非空=强制使用指定值
    targetFramework: config.get<string>('targetFramework', ''),
  };
}

// 生成 tasks.json - 已存在则跳过，不存在则添加
function generateTasksJson(workspaceRoot: string, selectedProjects: ProjectItem[]): void {
  const vscodeDir = path.join(workspaceRoot, '.vscode');
  const tasksJsonPath = path.join(vscodeDir, 'tasks.json');
  const cfg = getPluginConfig();

  if (!fs.existsSync(vscodeDir)) {
    fs.mkdirSync(vscodeDir, { recursive: true });
  }

  let existingTasks: any = { version: '2.0.0', tasks: [] };
  if (fs.existsSync(tasksJsonPath)) {
    try {
      const content = fs.readFileSync(tasksJsonPath, 'utf8');
      existingTasks = JSON.parse(content);
      if (!existingTasks.tasks) existingTasks.tasks = [];
    } catch (e) {
      vscode.window.showWarningMessage('tasks.json 格式有误，将重新生成');
      existingTasks = { version: '2.0.0', tasks: [] };
    }
  }

  // 覆盖模式：清空所有重新生成
  if (cfg.configUpdateMode === 'overwrite') {
    existingTasks.tasks = [];
  }

  const additionalBuildArgs = cfg.additionalBuildArgs ? ` ${cfg.additionalBuildArgs}` : '';

  // 为每个选中的项目生成或更新 build 任务
  for (const item of selectedProjects) {
    const projectPath = (item as any).projectPath || item.filePath;
    const projectName = path.basename(projectPath, '.csproj');
    const relativeProjectPath = path.relative(workspaceRoot, projectPath);
    const relativeProjectDir = path.relative(workspaceRoot, path.dirname(projectPath));

    const taskLabel = `build ${projectName}`;
    const newTask = {
      label: taskLabel,
      type: cfg.buildTaskType,
      command: `dotnet build "\${workspaceFolder}/${relativeProjectPath.replace(/\\/g, '/')}"${additionalBuildArgs}`,
      options: {
        cwd: `\${workspaceFolder}/${relativeProjectDir.replace(/\\/g, '/')}`
      },
      problemMatcher: cfg.buildTaskProblemMatcher,
      group: 'build',
      presentation: {
        echo: true,
        reveal: 'always',
        focus: false,
        panel: 'shared',
        showReuseMessage: true,
        clear: false
      }
    };

    // 查找是否已存在同名任务
    const existingIndex = existingTasks.tasks.findIndex((t: any) => t.label === taskLabel);
    if (existingIndex >= 0) {
      // 已存在：完全保留，不做任何更新
    } else {
      // 不存在：添加新任务
      existingTasks.tasks.push(newTask);
    }
  }

  // 确保默认的 build 任务存在
  const defaultBuildTask: any = {
    label: 'build',
    type: cfg.buildTaskType,
    command: `dotnet build "\${workspaceFolder}"${additionalBuildArgs}`,
    problemMatcher: cfg.buildTaskProblemMatcher,
    group: {
      kind: 'build',
      isDefault: true
    },
    presentation: {
      echo: true,
      reveal: 'always',
      focus: false,
      panel: 'shared',
      showReuseMessage: true,
      clear: false
    }
  };

  const existingBuildTask = existingTasks.tasks.find((t: any) => t.label === 'build');
  if (!existingBuildTask) {
    existingTasks.tasks.push(defaultBuildTask);
  }

  fs.writeFileSync(tasksJsonPath, JSON.stringify(existingTasks, null, 2), 'utf8');
}

// 生成调试配置的函数
async function generateLaunchConfig() {
  const selected = projectProvider.getSelectedProjects();
  if (selected.length === 0) {
    vscode.window.showInformationMessage('没有选中的项目，请先勾选至少一个项目');
    return;
  }

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('未打开工作区');
    return;
  }

  const vscodeDir = path.join(workspaceRoot, '.vscode');
  const launchJsonPath = path.join(vscodeDir, 'launch.json');
  const cfg = getPluginConfig();

  if (!fs.existsSync(vscodeDir)) {
    fs.mkdirSync(vscodeDir, { recursive: true });
  }

  generateTasksJson(workspaceRoot, selected);

  let existingConfig: any = { version: '0.2.0', configurations: [], compounds: [] };
  if (fs.existsSync(launchJsonPath)) {
    try {
      const content = fs.readFileSync(launchJsonPath, 'utf8');
      existingConfig = JSON.parse(content);
      if (!existingConfig.configurations) existingConfig.configurations = [];
      if (!existingConfig.compounds) existingConfig.compounds = [];
    } catch (e) {
      vscode.window.showWarningMessage('launch.json 格式有误，将重新生成');
      existingConfig = { version: '0.2.0', configurations: [], compounds: [] };
    }
  }

  // 覆盖模式：清空所有重新生成
  if (cfg.configUpdateMode === 'overwrite') {
    existingConfig.configurations = [];
    existingConfig.compounds = [];
  }

  const additionalArgs = cfg.additionalLaunchArgs ? cfg.additionalLaunchArgs.split(' ').filter(a => a) : [];

  for (const item of selected) {
    const projectPath = (item as any).projectPath || item.filePath;
    const projectDir = path.dirname(projectPath);
    const projectName = path.basename(projectPath, '.csproj');
    const relativeProjectDir = path.relative(workspaceRoot, projectDir);

    let targetFramework = cfg.targetFramework ? cfg.targetFramework.trim() : findTargetFramework(projectPath);
    if (!targetFramework) {
      targetFramework = 'net8.0';
    }

    const dllPath = `\${workspaceFolder}/${relativeProjectDir.replace(/\\/g, '/')}/bin/Debug/${targetFramework}/${projectName}.dll`;
    const configName = `.NET Launch: ${projectName}`;

    const newConfig: any = {
      name: configName,
      type: 'coreclr',
      request: 'launch',
      preLaunchTask: `build ${projectName}`,
      program: dllPath,
      args: additionalArgs,
      cwd: `\${workspaceFolder}/${relativeProjectDir.replace(/\\/g, '/')}`,
      console: cfg.consoleType,
      stopAtEntry: cfg.launchStopAtEntry
    };

    if (isWebProject(projectPath) && cfg.autoOpenBrowser) {
      newConfig.serverReadyAction = {
        action: 'openExternally',
        pattern: '\\bNow listening on:\\s+(https?://(?:\\[[0-9a-fA-F:]+(?:%[0-9a-zA-Z._-]+)?\\]|localhost|127\\.0\\.0\\.1|(?:[0-9]{1,3}\\.){3}[0-9]{1,3}):\\d+)'
      };
    }

    // 查找是否已存在同名配置
    const existingIndex = existingConfig.configurations.findIndex((c: any) => c.name === configName);
    if (existingIndex >= 0) {
      // 已存在：完全保留，不做任何更新
    } else {
      // 不存在：添加新配置
      existingConfig.configurations.push(newConfig);
    }
  }

  // 构建当前勾选的项目名称列表（只包含当前勾选的）
  const selectedConfigNames = selected.map(item => {
    const projectPath = (item as any).projectPath || item.filePath;
    const projectName = path.basename(projectPath, '.csproj');
    return `.NET Launch: ${projectName}`;
  });

  // 复合配置只包含当前勾选的项目
  const compoundName = `Launch All Selected`;
  const compound = {
    name: compoundName,
    configurations: selectedConfigNames
  };

  // 移除所有旧的复合配置，只保留最新的
  existingConfig.compounds = existingConfig.compounds.filter(
    (c: any) => c.name !== compoundName
  );
  existingConfig.compounds.push(compound);

  fs.writeFileSync(launchJsonPath, JSON.stringify(existingConfig, null, 2), 'utf8');

  let message = `已生成调试配置：${selected.length} 个项目已更新`;
  message += `，复合配置：${compoundName}`;

  vscode.window.showInformationMessage(
    message,
    '启动调试',
    '打开 launch.json'
  ).then(async selection => {
    if (selection === '启动调试') {
      // 直接启动刚生成的复合调试配置
      const started = await vscode.debug.startDebugging(
        vscode.workspace.workspaceFolders?.[0],
        compoundName
      );
      if (!started) {
        vscode.window.showErrorMessage('启动调试失败，请确认已安装 C# 扩展且 launch.json 配置正确');
      }
    } else if (selection === '打开 launch.json') {
      const doc = await vscode.workspace.openTextDocument(launchJsonPath);
      vscode.window.showTextDocument(doc);
    }
  });
}

export function activate(context: vscode.ExtensionContext) {
  const workspaceRoot = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0]?.uri.fsPath;
  if (!workspaceRoot) {
    vscode.window.showInformationMessage('没有打开工作区文件夹');
    return;
  }

  // 自动识别 C# 工作区：无 csproj 文件时隐藏视图（仅启动时检测，需重新加载窗口生效）
  const csprojFiles = findCsprojFiles(workspaceRoot);
  const hasCsproj = csprojFiles.length > 0;
  vscode.commands.executeCommand('setContext', 'csharpProjectsManager.isCSharpWorkspace', hasCsproj);

  // 复用扫描结果，避免 ProjectProvider 二次全量扫描
  projectProvider = new ProjectProvider(workspaceRoot, context, csprojFiles);
  vscode.window.registerTreeDataProvider('csharpProjectsManager', projectProvider);

  // 切换勾选
  const toggleCmd = vscode.commands.registerCommand('csharp-projects-manager.toggleCheck', (item: ProjectItem) => {
    projectProvider.toggleCheck(item);
  });

  // 刷新
  const refreshCmd = vscode.commands.registerCommand('csharp-projects-manager.refresh', () => {
    projectProvider.refresh();
  });

  // 编译所有选中项目
  const buildCmd = vscode.commands.registerCommand('csharp-projects-manager.buildSelected', async () => {
    const selected = projectProvider.getSelectedProjects();
    if (selected.length === 0) {
      vscode.window.showInformationMessage('没有选中的项目');
      return;
    }
    for (const item of selected) {
      vscode.window.showInformationMessage(`正在编译 ${item.label}...`);
      const terminal = vscode.window.createTerminal(`编译 ${item.label}`);
      terminal.sendText(`dotnet build "${item.filePath}"`);
      terminal.show();
    }
  });

  // 右键编译单个项目
  const buildProjectCmd = vscode.commands.registerCommand('csharp-projects-manager.buildProject', (item: ProjectItem) => {
    if (!item) return;
    vscode.window.showInformationMessage(`正在编译 ${item.label}...`);
    const terminal = vscode.window.createTerminal(`编译 ${item.label}`);
    terminal.sendText(`dotnet build "${item.filePath}"`);
    terminal.show();
  });

  // 搜索过滤（停止输入 1 秒后自动过滤，回车立即过滤并关闭；Esc 关闭）
  const filterCmd = vscode.commands.registerCommand('csharp-projects-manager.filterProjects', () => {
    if (filterInputBox) {
      filterInputBox.show();
      return;
    }
    const inputBox = vscode.window.createInputBox();
    let debounceHandle: ReturnType<typeof setTimeout> | undefined;
    const applyFilter = () => projectProvider.setFilter(inputBox.value);
    inputBox.title = '过滤项目';
    inputBox.placeholder = '输入关键词过滤项目（文件名或路径），留空则清除过滤，Esc 关闭';
    inputBox.value = projectProvider.getFilterText();
    // 防抖：停止输入 1 秒后自动过滤
    inputBox.onDidChangeValue(() => {
      if (debounceHandle) clearTimeout(debounceHandle);
      debounceHandle = setTimeout(applyFilter, 1000);
    });
    // 回车立即过滤并关闭输入框
    inputBox.onDidAccept(() => {
      if (debounceHandle) clearTimeout(debounceHandle);
      projectProvider.setFilter(inputBox.value);
      inputBox.hide(); // 触发 onDidHide 完成清理
    });
    inputBox.onDidHide(() => {
      if (debounceHandle) clearTimeout(debounceHandle);
      inputBox.dispose();
      filterInputBox = undefined;
    });
    filterInputBox = inputBox;
    inputBox.show();
  });

  // 切换"只显示勾选项目"（右键菜单，标题即状态：未开启时"只显示勾选项目"，开启时"显示全部项目"）
  // 状态存内存（不写配置文件）；菜单显隐由树节点 viewItem（project / projectCheckedOnly）驱动，不依赖 context key
  const toggleShowCheckedOnly = () => {
    const next = !projectProvider.getShowCheckedOnly();
    projectProvider.setShowCheckedOnly(next);
  };
  const toggleShowCheckedOnlyCmd = vscode.commands.registerCommand('csharp-projects-manager.toggleShowCheckedOnly', toggleShowCheckedOnly);
  const disableShowCheckedOnlyCmd = vscode.commands.registerCommand('csharp-projects-manager.disableShowCheckedOnly', toggleShowCheckedOnly);

  // 打开设置 - 显示所有配置项
  const settingsCmd = vscode.commands.registerCommand('csharp-projects-manager.openSettings', () => {
    vscode.commands.executeCommand('workbench.action.openSettings', '@ext:fireasy.csharp-projects-manager');
  });

  // 全选
  const selectAllCmd = vscode.commands.registerCommand('csharp-projects-manager.selectAll', () => {
    projectProvider.selectAll();
  });

  // 反选
  const invertSelectionCmd = vscode.commands.registerCommand('csharp-projects-manager.invertSelection', () => {
    projectProvider.invertSelection();
  });

  // 生成调试配置
  const generateLaunchCmd = vscode.commands.registerCommand(
    'csharp-projects-manager.generateLaunchConfig',
    generateLaunchConfig
  );

  // 监听配置变更（"只显示勾选项目"为内存状态，不监听配置）
  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('csharpProjectsManager.filterRegex')) {
      projectProvider.reapplyFilter();
    }
    // "加载主要配置文件"开关变更：重建树（展开状态随之刷新）
    if (event.affectsConfiguration('csharpProjectsManager.loadMainConfigFiles')) {
      projectProvider.refresh();
    }
  });

  context.subscriptions.push(
    toggleCmd,
    refreshCmd,
    buildCmd,
    buildProjectCmd,
    filterCmd,
    settingsCmd,
    selectAllCmd,
    invertSelectionCmd,
    generateLaunchCmd,
    toggleShowCheckedOnlyCmd,
    disableShowCheckedOnlyCmd,
    configListener
  );
}

export function deactivate() {}