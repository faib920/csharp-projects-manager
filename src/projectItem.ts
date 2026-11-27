import * as vscode from 'vscode';

export class ProjectItem extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    public readonly filePath: string,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
    public checked: boolean = false
  ) {
    super(label, collapsibleState);
    this.tooltip = filePath;
    this.description = filePath;
    this.contextValue = 'project';
  }
}