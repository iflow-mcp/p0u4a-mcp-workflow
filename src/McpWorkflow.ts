import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, ZodRawShape } from "zod";
import { McpActivityTool } from "./McpActivityTool.js";
import { WorkflowSessionManager } from "./WorkflowSessionManager.js";
import {
  WorkflowConfig,
  WorkflowStatus,
  ActivityContext,
  WorkflowToolResponse,
  WorkflowSession,
  ToolCallHint,
  ActivityResult,
  WorkflowStep,
  ToolCallPriority,
  BranchConfig,
  InferActivityInput,
  InferActivityOutput,
} from "./types.js";

/**
 * McpWorkflow orchestrates a sequence of McpActivityTool executions.
 * The workflow automatically registers itself as MCP tools when attached to a server,
 * coordinating the execution of multiple activity steps and managing state across tool calls.
 */
export class McpWorkflow<TPrevOutput = any> {
  public readonly name: string;
  public readonly description: string;
  private readonly _config: WorkflowConfig;
  private readonly _steps: WorkflowStep[] = [];
  private readonly _activities: Map<string, McpActivityTool> = new Map();
  private readonly _sessionManager: WorkflowSessionManager;
  private _registered: boolean = false;
  private _server: McpServer | null = null;
  private _lastSessionId: string | null = null;

  constructor(
    name: string,
    description: string,
    sessionManager?: WorkflowSessionManager,
    config?: WorkflowConfig
  ) {
    this.name = name;
    this.description = description;
    this._sessionManager = sessionManager ?? new WorkflowSessionManager();
    this._config = config ?? {};
  }

  /**
   * Adds a step to the workflow with full type inference.
   * The `data` parameter in `inputMapper` is typed as the previous step's output.
   */
  step<TActivity extends McpActivityTool<any, any>>(
    activity: TActivity,
    options?: {
      optional?: boolean;
      condition?: (memory: Map<string, any>) => boolean | Promise<boolean>;
      branches?: BranchConfig[];
      inputMapper?: (
        data: TPrevOutput,
        memory: Map<string, any>
      ) => InferActivityInput<TActivity>;
    }
  ): McpWorkflow<InferActivityOutput<TActivity>> {
    this._steps.push({ activity, ...options } as WorkflowStep<any>);
    return this as unknown as McpWorkflow<InferActivityOutput<TActivity>>;
  }

  /**
   * Attaches this workflow to an MCP server and automatically registers the workflow tools.
   * This will register two tools:
   * - `{workflow_name}_start`: Starts a new workflow execution
   * - `{workflow_name}_continue`: Continues an existing workflow session
   *
   * @param server - The MCP server instance to register tools with
   * @param options - Optional configuration for tool registration
   */
  attachToServer(
    server: McpServer,
    options?: {
      /** Custom title for the start tool */
      startToolTitle?: string;
      /** Custom title for the continue tool */
      continueToolTitle?: string;
      /** Whether to also register individual activities as standalone tools */
      registerActivities?: boolean;
    }
  ): void {
    if (this._registered) {
      throw new Error(
        `Workflow "${this.name}" is already registered with a server`
      );
    }

    this._validateConfig();
    this._registerActivities();
    this._registered = true;
    this._server = server;

    // Register the start tool
    const startToolName = `${this.name}_start`;
    server.registerTool(
      startToolName,
      {
        title: options?.startToolTitle || `Start ${this.name} Workflow`,
        description: this.description,
        inputSchema: this.getStartInputSchema(),
      },
      this.toMcpStartToolCallback()
    );

    // Register the continue tool
    const continueToolName = `${this.name}_continue`;
    server.registerTool(
      continueToolName,
      {
        title: options?.continueToolTitle || `Continue ${this.name} Workflow`,
        description: `Continues the ${this.name} workflow from a session`,
        inputSchema: {},
      },
      this.toMcpContinueToolCallback()
    );

    // Register the cancel tool
    const cancelToolName = `${this.name}_cancel`;
    server.registerTool(
      cancelToolName,
      {
        title: `Cancel ${this.name} Workflow`,
        description: `Cancels the ${this.name} workflow for a given session ID`,
        inputSchema: {
          sessionId: z.string(),
        },
      },
      this.toMcpCancelToolCallback()
    );

    // Register the pause tool
    const pauseToolName = `${this.name}_pause`;
    server.registerTool(
      pauseToolName,
      {
        title: `Pause ${this.name} Workflow`,
        description: `Pauses the ${this.name} workflow for a given session ID`,
        inputSchema: {
          sessionId: z.string(),
        },
      },
      this.toMcpPauseToolCallback()
    );

    // Optionally register individual activities as standalone tools
    if (options?.registerActivities) {
      for (const activity of this._activities.values()) {
        server.registerTool(
          activity.name,
          {
            title: activity.name,
            description: activity.description,
            inputSchema: activity.getInputSchema(),
            outputSchema: activity.getOutputSchema(),
          },
          activity.toMcpToolCallback()
        );
      }
    }
  }

  /**
   * Checks if this workflow has been attached to an MCP server
   */
  isRegistered(): boolean {
    return this._registered;
  }

  /**
   * Starts a new workflow execution
   */
  async start(input?: any): Promise<WorkflowToolResponse> {
    this._validateConfig();
    // Create a new session
    const session = await this._sessionManager.createSession(
      this.name,
      this._steps.length
    );
    this._lastSessionId = session.sessionId;

    // Store initial input if provided
    if (input) {
      await this._sessionManager.setMemory(
        session.sessionId,
        "__workflow_input__",
        input
      );
    }

    // Update status to running
    await this._sessionManager.updateSession(session.sessionId, {
      status: WorkflowStatus.RUNNING,
    });

    // Execute the first step with the provided input
    return this._executeStep(session.sessionId, 0, input);
  }

  /**
   * Continues a workflow execution from a specific session
   */
  async continue(): Promise<WorkflowToolResponse> {
    const sessionId = this._lastSessionId;
    if (!sessionId) {
      throw new Error("No active workflow session to continue.");
    }

    const session = await this._sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(`Workflow session ${sessionId} not found`);
    }

    if (session.status === WorkflowStatus.PAUSED) {
      await this._sessionManager.updateSession(sessionId, {
        status: WorkflowStatus.RUNNING,
      });
    } else if (session.status !== WorkflowStatus.RUNNING) {
      throw new Error(`Cannot continue workflow in status: ${session.status}`);
    }

    // Move to the next step
    const nextStepIndex = session.currentStep + 1;

    // Check if workflow is complete
    if (nextStepIndex >= this._steps.length) {
      return this._completeWorkflow(sessionId);
    }

    // Retrieve the previous step's output from memory
    let inputForNextStep = undefined;
    if (session.currentStep >= 0) {
      const previousStep = this._steps[session.currentStep];
      const previousActivityName = previousStep.activity.name;
      inputForNextStep = session.memory.get(previousActivityName);
    }

    // Execute the next step with the input from previous step
    return this._executeStep(sessionId, nextStepIndex, inputForNextStep);
  }

  /**
   * Builds tool call suggestions from activity result and step configuration
   */
  private async _buildToolCallSuggestions(
    stepIndex: number,
    result: ActivityResult,
    sessionId: string,
    stepInput: any
  ): Promise<ToolCallHint[]> {
    const suggestions: ToolCallHint[] = [];
    const step = this._steps[stepIndex];
    const isLastStep = stepIndex === this._steps.length - 1;
    const session = await this._sessionManager.getSession(sessionId);
    const memory = session?.memory || new Map<string, any>();

    // First, add suggestions from the activity result itself
    if (result.toolCallHints && result.toolCallHints.length > 0) {
      suggestions.push(...result.toolCallHints);
    }

    // Then, evaluate branch definitions from step configuration
    if (step.branches && result.data) {
      suggestions.push(
        ...this._buildBranchSuggestions(
          step,
          result,
          stepInput,
          memory,
          sessionId
        )
      );
    }

    // Always add the default "continue" option if not the last step
    if (!isLastStep) {
      const continueExists = suggestions.some(
        (s) => s.toolName === `${this.name}_continue`
      );

      if (!continueExists) {
        suggestions.push({
          toolName: `${this.name}_continue`,
          parameters: {},
          condition: "Continue to next step in workflow",
          priority: ToolCallPriority.MEDIUM, // Medium priority for default continuation
        });
      }
    }

    // Priority sorted ascending
    return suggestions.sort(
      (a, b) =>
        (a.priority || ToolCallPriority.MEDIUM) -
        (b.priority || ToolCallPriority.MEDIUM)
    );
  }

  private _buildBranchSuggestions(
    step: WorkflowStep,
    result: ActivityResult,
    stepInput: any,
    memory: Map<string, any>,
    sessionId: string
  ): ToolCallHint[] {
    let branchSuggestions = [];

    for (const branchConfig of step.branches!) {
      if (branchConfig.when(result.data, stepInput, memory)) {
        const parameters = branchConfig.with
          ? branchConfig.with(result.data, stepInput, memory)
          : result.data;

        branchSuggestions.push({
          toolName: branchConfig.call,
          parameters: {
            sessionId,
            ...parameters,
          },
          condition: branchConfig.description || `Branch: ${branchConfig.call}`,
          priority: ToolCallPriority.HIGH, // High priority for matched branch patterns
        });
      }
    }

    return branchSuggestions;
  }

  /**
   * Checks if a step should be skipped based on its condition
   */
  private async _shouldSkipStep(
    step: WorkflowStep,
    session: WorkflowSession
  ): Promise<boolean> {
    if (step.condition) {
      return !(await step.condition(session.memory));
    }
    return false;
  }

  /**
   * Executes a specific step in the workflow
   */
  private async _executeStep(
    sessionId: string,
    stepIndex: number,
    stepInput?: any
  ): Promise<WorkflowToolResponse> {
    const session = await this._sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(`Workflow session ${sessionId} not found`);
    }

    const step = this._steps[stepIndex];
    if (!step) {
      throw new Error(`Step ${stepIndex} not found in workflow`);
    }

    await this._sessionManager.updateSession(sessionId, {
      currentStep: stepIndex,
    });

    if (await this._shouldSkipStep(step, session)) {
      return this.continue();
    }

    const activity = step.activity;
    if (!activity) {
      const error = `Activity not found for step ${stepIndex}`;
      await this._failWorkflow(sessionId, error);
      throw new Error(error);
    }

    try {
      const result = await this._runActivityForStep(
        activity,
        session,
        stepIndex,
        stepInput
      );

      if (!result.success && !step.optional) {
        return this._handleFailedStep(
          sessionId,
          stepIndex,
          activity.name,
          result.error
        );
      }

      return this._handleSuccessfulStep(
        sessionId,
        stepIndex,
        activity.name,
        result,
        stepInput
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return this._handleFailedStep(
        sessionId,
        stepIndex,
        activity.name,
        errorMessage
      );
    }
  }

  /**
   * Runs the activity for a given step and records the execution
   */
  private async _runActivityForStep(
    activity: McpActivityTool,
    session: WorkflowSession,
    stepIndex: number,
    stepInput: any
  ): Promise<ActivityResult> {
    const step = this._steps[stepIndex];

    // Apply inputMapper to transform the input if defined
    // Otherwise pass the input as-is (expecting schemas to match)
    const mappedInput = step.inputMapper
      ? step.inputMapper(stepInput, session.memory)
      : stepInput;

    const context: ActivityContext = {
      input: mappedInput || {},
      sessionId: session.sessionId,
      memory: session.memory,
      metadata: {
        workflowName: this.name,
        currentStep: stepIndex,
        totalSteps: this._steps.length,
        startedAt: session.startedAt,
      },
    };

    this._logInfo(`[${activity.name}] began execution`);
    const startTime = Date.now();

    try {
      const result = await activity.execute(context);
      const duration = Date.now() - startTime;
      this._logInfo(`[${activity.name}] completed in ${duration}ms`);

      await this._sessionManager.recordStepExecution(
        session.sessionId,
        stepIndex,
        activity.name,
        new Date(startTime),
        new Date(),
        result.success ?? true,
        result.error
      );

      await this._sessionManager.setMemory(
        session.sessionId,
        activity.name,
        result.data
      );

      return result;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this._logError(`[${activity.name}] failed with error: ${errorMessage}`);
      throw error; // Re-throw the error to be caught by the calling method
    }
  }

  /**
   * Handles the logic for a successfully completed step
   */
  private async _handleSuccessfulStep(
    sessionId: string,
    stepIndex: number,
    activityName: string,
    result: ActivityResult,
    stepInput: any
  ): Promise<WorkflowToolResponse> {
    const isLastStep = stepIndex === this._steps.length - 1;
    if (isLastStep) {
      return this._completeWorkflow(sessionId);
    }

    const toolSuggestions = await this._buildToolCallSuggestions(
      stepIndex,
      result,
      sessionId,
      stepInput
    );

    const nextStep = this._steps[stepIndex + 1];
    const updatedSession = (await this._sessionManager.getSession(sessionId))!;
    const primarySuggestion = toolSuggestions[0];

    return {
      toolResult: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              message: `Step ${stepIndex} (${activityName}) completed successfully`,
              result: result.data,
              nextStep: {
                index: stepIndex + 1,
                activity: nextStep.activity.name,
              },
              progress: {
                current: stepIndex + 1,
                total: this._steps.length,
              },
              branchOptions:
                toolSuggestions.length > 1 ? toolSuggestions : undefined,
            }),
          },
        ],
        structuredContent: {
          sessionId: sessionId,
          stepResult: result.data,
          nextActivity: nextStep.activity.name,
          nextStepOptions: toolSuggestions,
        },
        _meta: {
          branchingEnabled: toolSuggestions.length > 1,
          suggestedNextTool: primarySuggestion?.toolName,
        },
      },
      session: updatedSession,
      nextInstructions: toolSuggestions,
    };
  }

  /**
   * Handles the logic for a failed step
   */
  private async _handleFailedStep(
    sessionId: string,
    stepIndex: number,
    activityName: string,
    error: string | undefined
  ): Promise<WorkflowToolResponse> {
    await this._failWorkflow(
      sessionId,
      error || "Activity failed without error message"
    );

    return {
      toolResult: {
        content: [
          {
            type: "text",
            text: `Workflow failed at step ${stepIndex} (${activityName}): ${error}`,
          },
        ],
        isError: true,
      },
      session: (await this._sessionManager.getSession(sessionId))!,
    };
  }

  /**
   * Completes the workflow successfully
   */
  private async _completeWorkflow(
    sessionId: string
  ): Promise<WorkflowToolResponse> {
    const session = await this._sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(`Workflow session ${sessionId} not found`);
    }

    await this._sessionManager.completeSession(
      sessionId,
      WorkflowStatus.COMPLETED
    );

    // Call the onSuccess callback if provided
    await this._config.onSuccess?.(session.memory, sessionId);

    // Call the onComplete callback if provided
    await this._config.onComplete?.(WorkflowStatus.COMPLETED, sessionId);

    const finalSession = (await this._sessionManager.getSession(sessionId))!;

    // Convert memory Map to plain object for serialization
    const memoryObject = Object.fromEntries(finalSession.memory);

    return {
      toolResult: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              message: "Workflow completed successfully",
              results: memoryObject,
              executionTime:
                finalSession.completedAt!.getTime() -
                finalSession.startedAt.getTime(),
            }),
          },
        ],
        structuredContent: {
          status: "completed",
          results: memoryObject,
        },
      },
      session: finalSession,
    };
  }

  /**
   * Cancels a workflow execution
   */
  async cancel(sessionId: string): Promise<void> {
    const session = await this._sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(`Workflow session ${sessionId} not found`);
    }

    await this._sessionManager.completeSession(
      sessionId,
      WorkflowStatus.CANCELLED
    );

    // Call the onComplete callback if provided
    await this._config.onComplete?.(WorkflowStatus.CANCELLED, sessionId);
  }

  /**
   * Pauses a workflow execution
   */
  async pause(sessionId: string): Promise<void> {
    const session = await this._sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(`Workflow session ${sessionId} not found`);
    }

    await this._sessionManager.updateSession(sessionId, {
      status: WorkflowStatus.PAUSED,
    });
  }

  /**
   * Gets the current status of a workflow session
   */
  async getSessionStatus(
    sessionId: string
  ): Promise<WorkflowSession | undefined> {
    return this._sessionManager.getSession(sessionId);
  }

  /**
   * Converts the workflow to an MCP tool callback that starts the workflow
   */
  toMcpStartToolCallback() {
    return async (args: any): Promise<CallToolResult> => {
      const response = await this.start(args);
      return response.toolResult;
    };
  }

  /**
   * Creates an MCP tool callback that continues the workflow
   */
  toMcpContinueToolCallback() {
    return async (): Promise<CallToolResult> => {
      // Continue automatically pulls from context, no need for input
      const response = await this.continue();
      return response.toolResult;
    };
  }

  /**
   * Creates an MCP tool callback that cancels the workflow
   */
  toMcpCancelToolCallback() {
    return async ({
      sessionId,
    }: {
      sessionId: string;
    }): Promise<CallToolResult> => {
      await this.cancel(sessionId);
      return {
        content: [
          {
            type: "text",
            text: `Workflow ${this.name} with session ID ${sessionId} has been cancelled.`,
          },
        ],
      };
    };
  }

  /**
   * Creates an MCP tool callback that pauses the workflow
   */
  toMcpPauseToolCallback() {
    return async ({
      sessionId,
    }: {
      sessionId: string;
    }): Promise<CallToolResult> => {
      await this.pause(sessionId);
      return {
        content: [
          {
            type: "text",
            text: `Workflow ${this.name} with session ID ${sessionId} has been paused.`,
          },
        ],
      };
    };
  }

  /**
   * Gets the input schema for the workflow start tool
   * Automatically uses the first activity's input schema
   */
  getStartInputSchema(): ZodRawShape {
    if (this._steps.length === 0) {
      return {};
    }

    const firstActivity = this._steps[0].activity;
    return firstActivity.getInputSchema();
  }

  /**
   * Fails the workflow
   */
  private async _failWorkflow(sessionId: string, error: string): Promise<void> {
    await this._sessionManager.completeSession(
      sessionId,
      WorkflowStatus.FAILED,
      error
    );

    // Call the onFailure callback if provided
    await this._config.onFailure?.(new Error(error), sessionId);

    // Call the onComplete callback if provided
    await this._config.onComplete?.(WorkflowStatus.FAILED, sessionId);
  }

  /**
   * Validates the workflow configuration
   */
  private _validateConfig(): void {
    if (!this._steps || this._steps.length === 0) {
      throw new Error("Workflow must have at least one step");
    }
  }

  /**
   * Logs an informational message to the server console and sends it to the client.
   */
  private _logInfo(message: string): void {
    if (this._server) {
      this._server.sendLoggingMessage({
        level: "info",
        data: message,
      });
    }
    console.info(message);
  }

  /**
   * Logs an error message to the server console and sends it to the client.
   */
  private _logError(message: string): void {
    if (this._server) {
      this._server.sendLoggingMessage({
        level: "error",
        data: message,
      });
    }
    console.error(message);
  }

  /**
   * Automatically registers all activities from the workflow steps
   */
  private _registerActivities(): void {
    for (const step of this._steps) {
      const activity = step.activity;
      if (!this._activities.has(activity.name)) {
        this._activities.set(activity.name, activity);
      }
    }
  }
}
