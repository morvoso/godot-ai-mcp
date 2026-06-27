#!/usr/bin/env node
/**
 * Godot AI MCP Server
 *
 * An enhanced MCP server for interacting with the Godot game engine.
 * Provides tools for launching the editor, running projects, capturing debug output,
 * scene management, script manipulation, and node operations.
 *
 * Based on @coding-solo/godot-mcp by Solomon Elias
 * https://github.com/Coding-Solo/godot-mcp
 *
 * Added tools: set_script, read_script, write_script, list_scripts,
 *              remove_node, get_scene_tree, set_node_property
 */
import { fileURLToPath } from 'url';
import { join, dirname, basename, normalize } from 'path';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

const DEBUG_MODE = process.env.DEBUG === 'true';
const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface ToolArgs {
  [key: string]: any;
}

interface McpToolResponse {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface ActiveProcess {
  process: ReturnType<typeof spawn>;
  output: string[];
  errors: string[];
}

/**
 * Main server class for the Godot AI MCP server
 */
class GodotAIServer {
  private server: Server;
  private activeProcess: ActiveProcess | null = null;
  private godotPath: string | null = null;
  private operationsScriptPath: string;
  private validatedPaths = new Map<string, boolean>();

  // Parameter name mappings between snake_case and camelCase
  private parameterMappings: Record<string, string> = {
    'project_path': 'projectPath',
    'scene_path': 'scenePath',
    'root_node_type': 'rootNodeType',
    'parent_node_path': 'parentNodePath',
    'node_type': 'nodeType',
    'node_name': 'nodeName',
    'texture_path': 'texturePath',
    'node_path': 'nodePath',
    'output_path': 'outputPath',
    'mesh_item_names': 'meshItemNames',
    'new_path': 'newPath',
    'file_path': 'filePath',
    'script_path': 'scriptPath',
    'script_language': 'scriptLanguage',
    'property_name': 'propertyName',
    'property_value': 'PropertyValue',
  };

  private reverseParameterMappings: Record<string, string> = {};

  constructor() {
    // Initialize reverse parameter mappings
    for (const [snakeCase, camelCase] of Object.entries(this.parameterMappings)) {
      this.reverseParameterMappings[camelCase] = snakeCase;
    }

    // Set the path to the operations script
    this.operationsScriptPath = join(__dirname, 'scripts', 'godot_operations.gd');

    // Initialize the MCP server
    this.server = new Server(
      { name: 'godot-ai-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } }
    );

    this.setupToolHandlers();

    this.server.onerror = (error) => console.error('[MCP Error]', error);

    process.on('SIGINT', async () => {
      await this.cleanup();
      process.exit(0);
    });
  }

  private logDebug(message: string): void {
    if (DEBUG_MODE) {
      console.error(`[DEBUG] ${message}`);
    }
  }

  private createErrorResponse(message: string, possibleSolutions: string[] = []): any {
    console.error(`[SERVER] Error: ${message}`);
    const response: McpToolResponse = {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
    if (possibleSolutions.length > 0) {
      response.content.push({
        type: 'text',
        text: 'Possible solutions:\n- ' + possibleSolutions.join('\n- '),
      });
    }
    return response;
  }

  private validatePath(path: string): boolean {
    if (!path || path.includes('..')) {
      return false;
    }
    return true;
  }

  private normalizeParameters(params: ToolArgs): ToolArgs {
    if (!params || typeof params !== 'object') return params;
    const result: ToolArgs = {};
    for (const key in params) {
      if (Object.prototype.hasOwnProperty.call(params, key)) {
        let normalizedKey = key;
        if (key.includes('_') && this.parameterMappings[key]) {
          normalizedKey = this.parameterMappings[key];
        }
        result[normalizedKey] =
          typeof params[key] === 'object' && params[key] !== null && !Array.isArray(params[key])
            ? this.normalizeParameters(params[key])
            : params[key];
      }
    }
    return result;
  }

  private convertCamelToSnakeCase(params: ToolArgs): ToolArgs {
    const result: ToolArgs = {};
    for (const key in params) {
      if (Object.prototype.hasOwnProperty.call(params, key)) {
        const snakeKey =
          this.reverseParameterMappings[key] ||
          key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        result[snakeKey] =
          typeof params[key] === 'object' && params[key] !== null && !Array.isArray(params[key])
            ? this.convertCamelToSnakeCase(params[key])
            : params[key];
      }
    }
    return result;
  }

  private async isValidGodotPath(path: string): Promise<boolean> {
    if (this.validatedPaths.has(path)) {
      return this.validatedPaths.get(path)!;
    }
    try {
      if (path !== 'godot' && !existsSync(path)) {
        this.validatedPaths.set(path, false);
        return false;
      }
      await execFileAsync(path, ['--version']);
      this.validatedPaths.set(path, true);
      return true;
    } catch {
      this.validatedPaths.set(path, false);
      return false;
    }
  }

  private async detectGodotPath(): Promise<void> {
    if (this.godotPath && await this.isValidGodotPath(this.godotPath)) return;

    if (process.env.GODOT_PATH) {
      const normalizedPath = normalize(process.env.GODOT_PATH);
      if (await this.isValidGodotPath(normalizedPath)) {
        this.godotPath = normalizedPath;
        return;
      }
    }

    const possiblePaths = ['godot'];
    if (process.platform === 'darwin') {
      possiblePaths.push(
        '/Applications/Godot.app/Contents/MacOS/Godot',
        `${process.env.HOME}/Applications/Godot.app/Contents/MacOS/Godot`
      );
    } else if (process.platform === 'win32') {
      possiblePaths.push('C:\\Program Files\\Godot\\Godot.exe');
    } else if (process.platform === 'linux') {
      possiblePaths.push(
        '/usr/bin/godot',
        '/usr/local/bin/godot',
        `${process.env.HOME}/.local/bin/godot`
      );
    }

    for (const path of possiblePaths) {
      const normalizedPath = normalize(path);
      if (await this.isValidGodotPath(normalizedPath)) {
        this.godotPath = normalizedPath;
        return;
      }
    }

    // Fallback
    this.godotPath = process.platform === 'win32' ? 'godot.exe' : 'godot';
  }

  private async executeOperation(
    operation: string,
    params: ToolArgs,
    projectPath: string
  ): Promise<{ stdout: string; stderr: string }> {
    if (!this.godotPath) await this.detectGodotPath();
    if (!this.godotPath) throw new Error('Could not find Godot executable');

    const snakeCaseParams = this.convertCamelToSnakeCase(params);
    const paramsJson = JSON.stringify(snakeCaseParams);

    const args = [
      '--headless',
      '--path',
      projectPath,
      '--script',
      this.operationsScriptPath,
      operation,
      paramsJson,
    ];

    this.logDebug(`Executing: ${this.godotPath} ${args.join(' ')}`);

    try {
      const { stdout, stderr } = await execFileAsync(this.godotPath, args);
      return { stdout: stdout ?? '', stderr: stderr ?? '' };
    } catch (error: any) {
      return {
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      };
    }
  }

  private async ensureGodotPath(): Promise<string> {
    if (!this.godotPath) await this.detectGodotPath();
    if (!this.godotPath) throw new Error('Could not find Godot executable');
    return this.godotPath;
  }

  private async cleanup(): Promise<void> {
    if (this.activeProcess) {
      this.activeProcess.process.kill();
      this.activeProcess = null;
    }
    await this.server.close();
  }

  // =====================================================
  // Tool Definitions & Handlers
  // =====================================================

  private setupToolHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        // --- Core tools ---
        {
          name: 'launch_editor',
          description: 'Launch Godot editor for a specific project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'run_project',
          description: 'Run the Godot project and capture output',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scene: { type: 'string', description: 'Optional: Specific scene to run' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'get_debug_output',
          description: 'Get the current debug output and errors',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'stop_project',
          description: 'Stop the currently running Godot project',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'get_godot_version',
          description: 'Get the installed Godot version',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'list_projects',
          description: 'List Godot projects in a directory',
          inputSchema: {
            type: 'object',
            properties: {
              directory: { type: 'string', description: 'Directory to search for Godot projects' },
              recursive: { type: 'boolean', description: 'Whether to search recursively (default: false)' },
            },
            required: ['directory'],
          },
        },
        {
          name: 'get_project_info',
          description: 'Retrieve metadata about a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
            },
            required: ['projectPath'],
          },
        },

        // --- Scene management tools ---
        {
          name: 'create_scene',
          description: 'Create a new Godot scene file',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path where the scene file will be saved (relative to project)' },
              rootNodeType: { type: 'string', description: 'Type of the root node (e.g., Node2D, Node3D)' },
            },
            required: ['projectPath', 'scenePath'],
          },
        },
        {
          name: 'add_node',
          description: 'Add a node to an existing scene',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
              parentNodePath: { type: 'string', description: 'Path to the parent node (e.g., "root" or "root/Player")' },
              nodeType: { type: 'string', description: 'Type of node to add (e.g., Sprite2D, CollisionShape2D)' },
              nodeName: { type: 'string', description: 'Name for the new node' },
              properties: { type: 'object', description: 'Optional properties to set on the node' },
            },
            required: ['projectPath', 'scenePath', 'nodeType', 'nodeName'],
          },
        },
        {
          name: 'remove_node',
          description: 'Remove a node from an existing scene',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
              nodePath: { type: 'string', description: 'Path to the node to remove (e.g., "root/Player/Sprite2D")' },
            },
            required: ['projectPath', 'scenePath', 'nodePath'],
          },
        },
        {
          name: 'get_scene_tree',
          description: 'Get the scene tree structure of a scene file',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
            },
            required: ['projectPath', 'scenePath'],
          },
        },
        {
          name: 'load_sprite',
          description: 'Load a sprite into a Sprite2D node',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
              nodePath: { type: 'string', description: 'Path to the Sprite2D node (e.g., "root/Player/Sprite2D")' },
              texturePath: { type: 'string', description: 'Path to the texture file (relative to project)' },
            },
            required: ['projectPath', 'scenePath', 'nodePath', 'texturePath'],
          },
        },
        {
          name: 'export_mesh_library',
          description: 'Export a scene as a MeshLibrary resource',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (.tscn) to export' },
              outputPath: { type: 'string', description: 'Path where the mesh library (.res) will be saved' },
              meshItemNames: { type: 'array', items: { type: 'string' }, description: 'Optional: Names of specific mesh items' },
            },
            required: ['projectPath', 'scenePath', 'outputPath'],
          },
        },
        {
          name: 'save_scene',
          description: 'Save changes to a scene file',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
              newPath: { type: 'string', description: 'Optional: New path to save the scene to' },
            },
            required: ['projectPath', 'scenePath'],
          },
        },

        // --- Script tools ---
        {
          name: 'set_script',
          description: 'Attach a script to a node in a scene. Creates the script file if it does not exist.',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
              nodePath: { type: 'string', description: 'Path to the node (e.g., "root/Player")' },
              scriptPath: { type: 'string', description: 'Path to the script file (relative to project, e.g., "scripts/player.gd")' },
              scriptLanguage: { type: 'string', description: 'Script language: "gdscript" or "csharp" (default: "gdscript")' },
              class_name: { type: 'string', description: 'Optional class name for the script (for C# or GDScript classes)' },
            },
            required: ['projectPath', 'scenePath', 'nodePath', 'scriptPath'],
          },
        },
        {
          name: 'read_script',
          description: 'Read the contents of a script file (.gd, .cs, .shader)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scriptPath: { type: 'string', description: 'Path to the script file (relative to project)' },
            },
            required: ['projectPath', 'scriptPath'],
          },
        },
        {
          name: 'write_script',
          description: 'Write or overwrite a script file. Use this to create new scripts or update existing ones.',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scriptPath: { type: 'string', description: 'Path to the script file (relative to project)' },
              content: { type: 'string', description: 'The script content to write' },
            },
            required: ['projectPath', 'scriptPath', 'content'],
          },
        },
        {
          name: 'list_scripts',
          description: 'List all script files in a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              extension: { type: 'string', description: 'Filter by extension: ".gd", ".cs", or ".shader" (default: all)' },
              directory: { type: 'string', description: 'Optional: Search only in this subdirectory' },
            },
            required: ['projectPath'],
          },
        },

        // --- Node property tools ---
        {
          name: 'set_node_property',
          description: 'Set a property on a node in a scene',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              scenePath: { type: 'string', description: 'Path to the scene file (relative to project)' },
              nodePath: { type: 'string', description: 'Path to the node (e.g., "root/Player")' },
              propertyName: { type: 'string', description: 'Name of the property to set' },
              propertyValue: { description: 'Value to set (can be string, number, boolean, or object for Vector2/Color etc)' },
            },
            required: ['projectPath', 'scenePath', 'nodePath', 'propertyName', 'propertyValue'],
          },
        },

        // --- UID tools ---
        {
          name: 'get_uid',
          description: 'Get the UID for a specific file in a Godot project (for Godot 4.4+)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              filePath: { type: 'string', description: 'Path to the file (relative to project)' },
            },
            required: ['projectPath', 'filePath'],
          },
        },
        {
          name: 'update_project_uids',
          description: 'Update UID references in a Godot project by resaving resources (for Godot 4.4+)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
            },
            required: ['projectPath'],
          },
        },
      ],
    }));

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      this.logDebug(`Handling tool request: ${request.params.name}`);
      const args = this.normalizeParameters(request.params.arguments ?? {});

      switch (request.params.name) {
        case 'launch_editor': return await this.handleLaunchEditor(args);
        case 'run_project': return await this.handleRunProject(args);
        case 'get_debug_output': return await this.handleGetDebugOutput();
        case 'stop_project': return await this.handleStopProject();
        case 'get_godot_version': return await this.handleGetGodotVersion();
        case 'list_projects': return await this.handleListProjects(args);
        case 'get_project_info': return await this.handleGetProjectInfo(args);
        case 'create_scene': return await this.handleCreateScene(args);
        case 'add_node': return await this.handleAddNode(args);
        case 'remove_node': return await this.handleRemoveNode(args);
        case 'get_scene_tree': return await this.handleGetSceneTree(args);
        case 'load_sprite': return await this.handleLoadSprite(args);
        case 'export_mesh_library': return await this.handleExportMeshLibrary(args);
        case 'save_scene': return await this.handleSaveScene(args);
        case 'set_script': return await this.handleSetScript(args);
        case 'read_script': return await this.handleReadScript(args);
        case 'write_script': return await this.handleWriteScript(args);
        case 'list_scripts': return await this.handleListScripts(args);
        case 'set_node_property': return await this.handleSetNodeProperty(args);
        case 'get_uid': return await this.handleGetUid(args);
        case 'update_project_uids': return await this.handleUpdateProjectUids(args);
        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
      }
    });
  }

  // =====================================================
  // Tool Handlers
  // =====================================================

  private async handleLaunchEditor(args: ToolArgs): Promise<any> {
    if (!args.projectPath) {
      return this.createErrorResponse('Project path is required');
    }
    if (!this.validatePath(args.projectPath)) {
      return this.createErrorResponse('Invalid project path');
    }

    try {
      const godotPath = await this.ensureGodotPath();
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return this.createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
      }

      spawn(godotPath, ['-e', '--path', args.projectPath], { stdio: 'pipe' });
      return { content: [{ type: 'text', text: `Godot editor launched for project at ${args.projectPath}.` }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to launch Godot editor: ${error.message}`);
    }
  }

  private async handleRunProject(args: ToolArgs): Promise<any> {
    if (!args.projectPath) {
      return this.createErrorResponse('Project path is required');
    }
    if (!this.validatePath(args.projectPath)) {
      return this.createErrorResponse('Invalid project path');
    }

    try {
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return this.createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
      }

      if (this.activeProcess) {
        this.activeProcess.process.kill();
      }

      const godotPath = await this.ensureGodotPath();
      const cmdArgs = ['-d', '--path', args.projectPath];
      if (args.scene && this.validatePath(args.scene)) {
        cmdArgs.push(args.scene);
      }

      const process = spawn(godotPath, cmdArgs, { stdio: 'pipe' });
      const output: string[] = [];
      const errors: string[] = [];

      process.stdout?.on('data', (data) => output.push(...data.toString().split('\n')));
      process.stderr?.on('data', (data) => errors.push(...data.toString().split('\n')));
      process.on('exit', () => {
        if (this.activeProcess?.process === process) this.activeProcess = null;
      });

      this.activeProcess = { process, output, errors };
      return { content: [{ type: 'text', text: 'Godot project started in debug mode. Use get_debug_output to see output.' }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to run Godot project: ${error.message}`);
    }
  }

  private handleGetDebugOutput(): any {
    if (!this.activeProcess) {
      return this.createErrorResponse('No active Godot process. Use run_project first.');
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({ output: this.activeProcess.output, errors: this.activeProcess.errors }, null, 2) }],
    };
  }

  private async handleStopProject(): Promise<any> {
    if (!this.activeProcess) {
      return this.createErrorResponse('No active Godot process to stop.');
    }
    this.activeProcess.process.kill();
    this.activeProcess = null;
    return { content: [{ type: 'text', text: 'Godot project stopped.' }] };
  }

  private async handleGetGodotVersion(): Promise<any> {
    try {
      const godotPath = await this.ensureGodotPath();
      const { stdout } = await execFileAsync(godotPath, ['--version']);
      return { content: [{ type: 'text', text: `Godot version: ${stdout.trim()}` }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to get Godot version: ${error.message}`);
    }
  }

  private handleListProjects(args: ToolArgs): any {
    if (!args.directory) {
      return this.createErrorResponse('Directory is required');
    }

    const projects: Array<{ path: string; name: string }> = [];
    const searchDir = (dir: string, recursive: boolean): void => {
      try {
        const projectFile = join(dir, 'project.godot');
        if (existsSync(projectFile)) {
          projects.push({ path: dir, name: basename(dir) });
        }
        if (recursive) {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
              searchDir(join(dir, entry.name), true);
            }
          }
        }
      } catch { /* skip unreadable dirs */ }
    };

    searchDir(args.directory, args.recursive ?? false);
    return {
      content: [{ type: 'text', text: projects.length > 0 ? JSON.stringify(projects, null, 2) : 'No Godot projects found.' }],
    };
  }

  private async handleGetProjectInfo(args: ToolArgs): Promise<any> {
    if (!args.projectPath) {
      return this.createErrorResponse('Project path is required');
    }

    try {
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return this.createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
      }

      const content = readFileSync(projectFile, 'utf-8');
      const info: Record<string, any> = { path: args.projectPath, name: basename(args.projectPath) };

      // Parse key project settings
      const nameMatch = content.match(/config\/name\s*=\s*"([^"]*)"/);
      if (nameMatch) info.configName = nameMatch[1];

      const versionMatch = content.match(/config\/features\s*=\s*\[([^\]]*)\]/);
      if (versionMatch) info.features = versionMatch[1].replace(/"/g, '').split(',').map((s: string) => s.trim());

      const godotVersionMatch = content.match(/config\/godot_version\s*=\s*"([^"]*)"/);
      if (godotVersionMatch) info.godotVersion = godotVersionMatch[1];

      // Count files
      const countFiles = (dir: string, ext: string): number => {
        let count = 0;
        const walk = (d: string): void => {
          try {
            for (const entry of readdirSync(d, { withFileTypes: true })) {
              if (entry.isDirectory() && !entry.name.startsWith('.')) {
                walk(join(d, entry.name));
              } else if (entry.name.endsWith(ext)) {
                count++;
              }
            }
          } catch { /* skip */ }
        };
        walk(dir);
        return count;
      };

      info.sceneCount = countFiles(args.projectPath, '.tscn');
      info.scriptCount = countFiles(args.projectPath, '.gd') + countFiles(args.projectPath, '.cs');
      info.assetCount = countFiles(args.projectPath, '.png') + countFiles(args.projectPath, '.jpg') + countFiles(args.projectPath, '.ogg') + countFiles(args.projectPath, '.wav');

      return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to get project info: ${error.message}`);
    }
  }

  private async handleCreateScene(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath) {
      return this.createErrorResponse('projectPath and scenePath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('create_scene', args, args.projectPath);
      if (stderr && !stdout.includes('successfully')) {
        return this.createErrorResponse(`Failed to create scene: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || `Scene created at ${args.scenePath}` }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to create scene: ${error.message}`);
    }
  }

  private async handleAddNode(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath || !args.nodeType || !args.nodeName) {
      return this.createErrorResponse('projectPath, scenePath, nodeType, and nodeName are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('add_node', args, args.projectPath);
      if (stderr && !stdout.includes('successfully')) {
        return this.createErrorResponse(`Failed to add node: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || `Node '${args.nodeName}' added successfully` }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to add node: ${error.message}`);
    }
  }

  private async handleRemoveNode(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath || !args.nodePath) {
      return this.createErrorResponse('projectPath, scenePath, and nodePath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('remove_node', args, args.projectPath);
      if (stderr && !stdout.includes('removed') && !stdout.includes('Removed')) {
        return this.createErrorResponse(`Failed to remove node: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || `Node at '${args.nodePath}' removed successfully` }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to remove node: ${error.message}`);
    }
  }

  private async handleGetSceneTree(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath) {
      return this.createErrorResponse('projectPath and scenePath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('get_scene_tree', args, args.projectPath);
      if (stderr && !stdout.includes('Scene tree')) {
        return this.createErrorResponse(`Failed to get scene tree: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to get scene tree: ${error.message}`);
    }
  }

  private async handleLoadSprite(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath || !args.nodePath || !args.texturePath) {
      return this.createErrorResponse('projectPath, scenePath, nodePath, and texturePath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('load_sprite', args, args.projectPath);
      if (stderr && !stdout.includes('successfully')) {
        return this.createErrorResponse(`Failed to load sprite: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || 'Sprite loaded successfully' }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to load sprite: ${error.message}`);
    }
  }

  private async handleExportMeshLibrary(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath || !args.outputPath) {
      return this.createErrorResponse('projectPath, scenePath, and outputPath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('export_mesh_library', args, args.projectPath);
      if (stderr && !stdout.includes('successfully')) {
        return this.createErrorResponse(`Failed to export mesh library: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || 'MeshLibrary exported successfully' }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to export mesh library: ${error.message}`);
    }
  }

  private async handleSaveScene(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath) {
      return this.createErrorResponse('projectPath and scenePath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('save_scene', args, args.projectPath);
      if (stderr && !stdout.includes('successfully')) {
        return this.createErrorResponse(`Failed to save scene: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || 'Scene saved successfully' }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to save scene: ${error.message}`);
    }
  }

  // =====================================================
  // Script Tools
  // =====================================================

  private async handleSetScript(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath || !args.nodePath || !args.scriptPath) {
      return this.createErrorResponse('projectPath, scenePath, nodePath, and scriptPath are required');
    }

    try {
      // If script doesn't exist, create a basic one
      const fullScriptPath = args.scriptPath.startsWith('res://')
        ? args.scriptPath
        : `res://${args.scriptPath}`;

      const absoluteScriptPath = join(args.projectPath, args.scriptPath);

      if (!existsSync(absoluteScriptPath)) {
        const language = args.scriptLanguage || 'gdscript';
        const className = args.class_name || '';

        if (language === 'csharp' || args.scriptPath.endsWith('.cs')) {
          const classNameCs = className || basename(args.scriptPath, '.cs');
          const rootNodeType = await this.getNodeType(args.projectPath, args.scenePath, args.nodePath);
          const baseClass = rootNodeType || 'Node';
          const content = `using Godot;

public partial class ${classNameCs} : ${baseClass}
{
    public override void _Ready()
    {
    }
}`;
          // Ensure directory exists
          const scriptDir = dirname(absoluteScriptPath);
          if (!existsSync(scriptDir)) {
            require('fs').mkdirSync(scriptDir, { recursive: true });
          }
          writeFileSync(absoluteScriptPath, content);
          this.logDebug(`Created C# script at ${absoluteScriptPath}`);
        } else {
          const rootNodeType = await this.getNodeType(args.projectPath, args.scenePath, args.nodePath);
          let content = '';
          if (className) {
            content = `class_name ${className}\n`;
          }
          if (rootNodeType) {
            content += `extends ${rootNodeType}\n`;
          } else {
            content += `extends Node\n`;
          }
          content += `\nfunc _ready():\n\tpass\n`;

          const scriptDir = dirname(absoluteScriptPath);
          if (!existsSync(scriptDir)) {
            require('fs').mkdirSync(scriptDir, { recursive: true });
          }
          writeFileSync(absoluteScriptPath, content);
          this.logDebug(`Created GDScript at ${absoluteScriptPath}`);
        }
      }

      // Now attach the script to the node using Godot headless
      const { stdout, stderr } = await this.executeOperation('set_script', args, args.projectPath);
      if (stderr && !stdout.includes('attached') && !stdout.includes('Attached') && !stdout.includes('script')) {
        return this.createErrorResponse(`Failed to attach script: ${stderr}`);
      }
      return {
        content: [{ type: 'text', text: stdout.trim() || `Script '${args.scriptPath}' attached to node '${args.nodePath}'` }],
      };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to set script: ${error.message}`);
    }
  }

  private async handleReadScript(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scriptPath) {
      return this.createErrorResponse('projectPath and scriptPath are required');
    }

    try {
      const fullPath = join(args.projectPath, args.scriptPath);
      if (!existsSync(fullPath)) {
        return this.createErrorResponse(`Script not found: ${fullPath}`);
      }
      const content = readFileSync(fullPath, 'utf-8');
      return {
        content: [{ type: 'text', text: `--- ${args.scriptPath} ---\n${content}` }],
      };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to read script: ${error.message}`);
    }
  }

  private async handleWriteScript(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scriptPath || !args.content) {
      return this.createErrorResponse('projectPath, scriptPath, and content are required');
    }

    try {
      const fullPath = join(args.projectPath, args.scriptPath);
      const dir = dirname(fullPath);
      if (!existsSync(dir)) {
        require('fs').mkdirSync(dir, { recursive: true });
      }
      writeFileSync(fullPath, args.content);
      return {
        content: [{ type: 'text', text: `Script written to ${args.scriptPath} (${args.content.length} bytes)` }],
      };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to write script: ${error.message}`);
    }
  }

  private handleListScripts(args: ToolArgs): any {
    if (!args.projectPath) {
      return this.createErrorResponse('projectPath is required');
    }

    const extensions = args.extension
      ? [args.extension]
      : ['.gd', '.cs', '.shader', '.gdshader'];

    const scripts: string[] = [];
    const searchPath = args.directory ? join(args.projectPath, args.directory) : args.projectPath;

    const walk = (dir: string): void => {
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            walk(join(dir, entry.name));
          } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
            const relativePath = join(dir, entry.name).substring(args.projectPath.length + 1);
            scripts.push(relativePath);
          }
        }
      } catch { /* skip */ }
    };

    walk(searchPath);
    return {
      content: [{ type: 'text', text: scripts.length > 0 ? JSON.stringify(scripts, null, 2) : 'No scripts found.' }],
    };
  }

  // =====================================================
  // Node Property Tools
  // =====================================================

  private async handleSetNodeProperty(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.scenePath || !args.nodePath || !args.propertyName) {
      return this.createErrorResponse('projectPath, scenePath, nodePath, and propertyName are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('set_node_property', args, args.projectPath);
      if (stderr && !stdout.includes('set') && !stdout.includes('Set')) {
        return this.createErrorResponse(`Failed to set property: ${stderr}`);
      }
      return {
        content: [{ type: 'text', text: stdout.trim() || `Property '${args.propertyName}' set on node '${args.nodePath}'` }],
      };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to set node property: ${error.message}`);
    }
  }

  // =====================================================
  // UID Tools
  // =====================================================

  private async handleGetUid(args: ToolArgs): Promise<any> {
    if (!args.projectPath || !args.filePath) {
      return this.createErrorResponse('projectPath and filePath are required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('get_uid', args, args.projectPath);
      if (stderr && !stdout.includes('UID') && !stdout.includes('uid')) {
        return this.createErrorResponse(`Failed to get UID: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to get UID: ${error.message}`);
    }
  }

  private async handleUpdateProjectUids(args: ToolArgs): Promise<any> {
    if (!args.projectPath) {
      return this.createErrorResponse('projectPath is required');
    }

    try {
      const { stdout, stderr } = await this.executeOperation('resave_resources', args, args.projectPath);
      if (stderr && !stdout.includes('complete')) {
        return this.createErrorResponse(`Failed to update UIDs: ${stderr}`);
      }
      return { content: [{ type: 'text', text: stdout.trim() || 'UID update complete' }] };
    } catch (error: any) {
      return this.createErrorResponse(`Failed to update UIDs: ${error.message}`);
    }
  }

  // =====================================================
  // Helper Methods
  // =====================================================

  private async getNodeType(projectPath: string, scenePath: string, nodePath: string): Promise<string | null> {
    try {
      const { stdout } = await this.executeOperation('get_node_type', { scenePath, nodePath }, projectPath);
      const match = stdout.match(/Node type:\s*(\w+)/);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  // =====================================================
  // Start the server
  // =====================================================

  async start(): Promise<void> {
    await this.detectGodotPath();
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('[SERVER] Godot AI MCP server started');
  }
}

// Start the server
const server = new GodotAIServer();
server.start().catch((error) => {
  console.error('[SERVER] Failed to start:', error);
  process.exit(1);
});
