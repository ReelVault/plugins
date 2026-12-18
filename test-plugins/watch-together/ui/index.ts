/** Source for the dependency-free player-footer element. Compiled to ui/dist/index.js. */
const PLUGIN_ID = "org.reelvault.test.watch-together";
const ROOM_EVENT = `plugin:${PLUGIN_ID}:room`;
const DRIFT_TOLERANCE_SECONDS = 0.5;

interface PlayerState {
	currentTime?: number;
}

interface ReelVaultHost {
	readonly context: {
		readonly params: Record<string, string>;
		readonly user?: { readonly id?: string } | undefined;
	};
	readonly api: {
		call<TResult = unknown>(path: string, options?: { method?: "GET" | "POST" | undefined; body?: unknown }): Promise<TResult>;
	};
	play(): void;
	pause(): void;
	seek(time: number): void;
	setRate(rate: number): void;
	getPlayerState(): PlayerState;
	onEvent(event: string, listener: (payload: unknown) => void): () => void;
	onPlayerState(listener: (state: PlayerState) => void): () => void;
	toast(level: "error" | "success" | "info", message: string): void;
}

interface PlaybackState {
	position: number;
	playing: boolean;
	rate: number;
	updatedAt: string;
}

interface ChatMessage {
	id?: string;
	userId?: string;
	text?: string;
	at?: string;
}

interface RoomView {
	roomId?: string;
	hostUserId?: string;
	mediaFileId?: string;
	position?: number;
	playing?: boolean;
	rate?: number;
	updatedAt?: string;
	chat?: ChatMessage[];
}

interface ChatResponse {
	message?: ChatMessage;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampPosition(value: unknown): number {
	const position = finite(value, 0);

	return position < 0 ? 0 : position;
}

function computeTargetPosition(state: PlaybackState, nowMs: number): number {
	const anchored = clampPosition(state.position);
	if (!(state.playing && Number.isFinite(nowMs))) return anchored;
	const updatedAtMs = Date.parse(state.updatedAt);
	if (!Number.isFinite(updatedAtMs)) return anchored;
	const elapsedSeconds = Math.max(0, (nowMs - updatedAtMs) / 1000);
	const rate = state.rate > 0 ? state.rate : 1;

	return clampPosition(anchored + elapsedSeconds * rate);
}

function shouldSeek(current: number, target: number, tolerance: number): boolean {
	if (!(Number.isFinite(current) && Number.isFinite(target))) return true;

	return Math.abs(current - target) > Math.max(0, finite(tolerance, DRIFT_TOLERANCE_SECONDS));
}

const CONTROL_STYLES = `
	:host { display: inline-flex; align-items: center; gap: 6px; position: relative; font-size: 12px; }
	.status { font-variant-numeric: tabular-nums; color: var(--muted-foreground, #888); }
	input { width: 90px; border: 1px solid var(--border, #8885); border-radius: 6px; background: transparent;
		color: inherit; padding: 3px 6px; font-size: 12px; }
	button { border: 1px solid var(--border, #8885); background: var(--secondary, #8882); color: inherit;
		border-radius: 6px; padding: 4px 8px; cursor: pointer; font-size: 12px; }
	button:disabled { opacity: 0.4; cursor: not-allowed; }
	.chat { position: absolute; bottom: 100%; right: 0; width: 280px; padding: 8px; z-index: 20;
		border: 1px solid var(--border, #8885); border-radius: 8px;
		background: var(--background, #111); color: var(--foreground, #eee); }
	.chat-log { max-height: 160px; overflow: auto; margin-bottom: 6px; }
	.chat-log div { padding: 2px 0; overflow-wrap: anywhere; }
	.chat-row { display: flex; gap: 4px; }
	.chat-row input { flex: 1; width: auto; }
`;

function createInput(dataAttribute: string, ariaLabel: string, placeholder: string): HTMLInputElement {
	const input = document.createElement("input");
	input.setAttribute(dataAttribute, "");
	input.setAttribute("aria-label", ariaLabel);
	input.placeholder = placeholder;
	return input;
}

function createButton(action: string, label: string, disabled = true): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.dataset.action = action;
	button.textContent = label;
	button.disabled = disabled;
	return button;
}

class WatchTogetherControls extends HTMLElement {
	#host: ReelVaultHost | null = null;
	#room: RoomView | null = null;
	#roomId: string | null = null;
	#isHost = false;
	#offRoom: (() => void) | null = null;
	#offPlayer: (() => void) | null = null;
	#pending: Promise<unknown> | null = null;
	#currentTime = 0;
	readonly #status: HTMLElement | null;
	readonly #chatPanel: HTMLElement | null;
	readonly #chatLog: HTMLElement | null;
	readonly #chatInput: HTMLInputElement | null;
	readonly #codeInput: HTMLInputElement | null;
	readonly #inviteInput: HTMLInputElement | null;

	constructor() {
		super();
		const shadow = this.attachShadow({ mode: "open" });
		const style = document.createElement("style");
		style.textContent = CONTROL_STYLES;
		const status = document.createElement("span");
		status.className = "status";
		status.setAttribute("data-status", "");
		status.textContent = "plugin host unavailable";
		const codeInput = createInput("data-code", "Room code", "Room code");
		const inviteInput = createInput("data-invite", "Invite token", "Invite (optional)");
		const chatInput = createInput("data-chat-input", "Chat message", "Message");
		const chatPanel = document.createElement("div");
		chatPanel.className = "chat";
		chatPanel.setAttribute("data-chat", "");
		chatPanel.hidden = true;
		const chatLog = document.createElement("div");
		chatLog.className = "chat-log";
		chatLog.setAttribute("data-chat-log", "");
		const chatRow = document.createElement("div");
		chatRow.className = "chat-row";
		chatRow.append(chatInput, createButton("send-chat", "Send", false));
		chatPanel.append(chatLog, chatRow);
		shadow.append(
			style,
			status,
			codeInput,
			inviteInput,
			createButton("join", "Join"),
			createButton("leave", "Leave"),
			createButton("play", "Play"),
			createButton("pause", "Pause"),
			createButton("seek", "Seek to host"),
			createButton("chat", "Chat"),
			chatPanel,
		);
		this.#status = status;
		this.#chatPanel = chatPanel;
		this.#chatLog = chatLog;
		this.#chatInput = chatInput;
		this.#codeInput = codeInput;
		this.#inviteInput = inviteInput;
		for (const button of shadow.querySelectorAll<HTMLButtonElement>("button[data-action]")) {
			button.addEventListener("click", () => this.#onAction(button.dataset.action));
		}
	}

	get reelvaultHost(): ReelVaultHost | null {
		return this.#host;
	}

	set reelvaultHost(host: ReelVaultHost | null) {
		if (host === this.#host) return;
		this.#teardown();
		this.#host = host;
		if (this.isConnected && host !== null) this.#start();
		else this.#renderUnavailable();
	}

	connectedCallback(): void {
		if (this.#host !== null) this.#start();
		else this.#renderUnavailable();
	}

	disconnectedCallback(): void {
		this.#teardown();
	}

	#teardown(): void {
		if (this.#offRoom !== null) this.#offRoom();
		if (this.#offPlayer !== null) this.#offPlayer();
		this.#offRoom = null;
		this.#offPlayer = null;
		if (this.#pending !== null) this.#pending = null;
	}

	#renderUnavailable(): void {
		if (this.#status !== null) this.#status.textContent = "plugin host unavailable";
		this.#setControls(false);
	}

	#start(): void {
		const host = this.#host;
		if (host === null || this.#offRoom !== null) return;
		this.#offRoom = host.onEvent(ROOM_EVENT, (payload) => this.#onRoomEvent(payload));
		this.#offPlayer = host.onPlayerState((state) => {
			this.#currentTime = finite(state.currentTime, this.#currentTime);
			this.#renderStatus();
		});
		this.#pending = this.#loadRoom();
	}

	async #loadRoom(): Promise<void> {
		const host = this.#host;
		if (host === null) return;
		const fromUrl = new URLSearchParams(window.location.search).get("roomId");
		const roomId = host.context.params.roomId ?? fromUrl;
		if (roomId === null || roomId.length === 0) {
			this.#setStatus("No room — enter a code to join");
			this.#renderControls();
			return;
		}
		this.#roomId = roomId;
		if (this.#codeInput !== null) this.#codeInput.value = roomId;
		try {
			const view = await host.api.call<RoomView>(`/rooms/${encodeURIComponent(roomId)}`);
			this.#applyRoom(view);
		} catch {
			this.#setStatus(`Room ${roomId} is unavailable`);
			this.#renderControls();
		}
	}

	#applyRoom(view: RoomView): void {
		this.#room = view;
		if (typeof view.roomId === "string") this.#roomId = view.roomId;
		const rate = finite(view.rate, 1);
		if (rate > 0) this.#host?.setRate(rate);
		if (Array.isArray(view.chat)) {
			if (this.#chatLog !== null) this.#chatLog.replaceChildren();
			for (const message of view.chat.slice(-50)) this.#appendChat(message);
		}
		this.#renderStatus();
	}

	#mergeRoom(patch: Partial<RoomView>): void {
		const current = this.#room ?? {};

		this.#room = { ...current, ...patch };
	}

	#onRoomEvent(payload: unknown): void {
		if (!isObject(payload)) return;
		const host = this.#host;
		const data = isObject(payload.data) ? payload.data : {};
		if (payload.type === "state") {
			const state: PlaybackState = {
				position: finite(data.position, 0),
				playing: data.playing === true,
				rate: finite(data.rate, 1),
				updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : "",
			};
			const target = computeTargetPosition(state, Date.now());
			if (host !== null) {
				if (shouldSeek(this.#currentTime, target, finite(data.tolerance, DRIFT_TOLERANCE_SECONDS))) host.seek(target);
				if (state.rate > 0) host.setRate(state.rate);
				if (state.playing) host.play();
				else host.pause();
			}
			this.#mergeRoom({
				roomId: typeof data.roomId === "string" ? data.roomId : (this.#roomId ?? undefined),
				hostUserId: typeof data.hostUserId === "string" ? data.hostUserId : this.#room?.hostUserId,
				position: state.position,
				playing: state.playing,
				rate: state.rate,
				updatedAt: state.updatedAt,
			});
			this.#renderStatus();
		} else if (payload.type === "chat") {
			if (isObject(data.message)) this.#appendChat(data.message);
		} else if (payload.type === "member") {
			if (typeof data.hostUserId === "string") this.#mergeRoom({ hostUserId: data.hostUserId });
			this.#renderStatus();
		} else if (payload.type === "ready") {
			this.#renderStatus(data.allReady === true ? " · all ready" : "");
		} else if (payload.type === "closed") {
			this.#room = null;
			this.#roomId = null;
			this.#setStatus(`Room closed${typeof data.reason === "string" ? ` (${data.reason})` : ""}`);
			this.#renderControls();
		}
	}

	#appendChat(message: unknown): void {
		if (this.#chatLog === null || !isObject(message)) return;
		const line = document.createElement("div");
		line.textContent = `${typeof message.userId === "string" ? message.userId : "?"}: ${
			typeof message.text === "string" ? message.text : ""
		}`;
		this.#chatLog.append(line);
		while (this.#chatLog.childElementCount > 50) this.#chatLog.firstElementChild?.remove();
	}

	#setStatus(text: string): void {
		if (this.#status !== null) this.#status.textContent = text;
	}

	#renderStatus(extra = ""): void {
		const room = this.#room;
		const host = this.#host;
		if (room === null || host === null) {
			this.#setStatus(host === null ? "plugin host unavailable" : "No room — enter a code to join");
			this.#renderControls();
			return;
		}
		const userId = host.context.user?.id;
		this.#isHost = typeof room.hostUserId === "string" && room.hostUserId === userId;
		const position = finite(room.position, 0).toFixed(1);
		const playback = room.playing === true ? "playing" : "paused";
		const role = this.#isHost ? "host" : "guest";
		this.#setStatus(`Room ${typeof room.roomId === "string" ? room.roomId : "?"} · ${playback} @ ${position}s · ${role}${extra}`);
		this.#renderControls();
	}

	#setControls(enabled: boolean): void {
		const shadow = this.shadowRoot;
		if (shadow === null) return;
		for (const button of shadow.querySelectorAll<HTMLButtonElement>("button[data-action]")) button.disabled = !enabled;
	}

	#renderControls(): void {
		const shadow = this.shadowRoot;
		if (shadow === null) return;
		const hasHost = this.#host !== null;
		const hasRoom = this.#room !== null && this.#roomId !== null;
		for (const button of shadow.querySelectorAll<HTMLButtonElement>("button[data-action]")) {
			const action = button.dataset.action;
			if (action === "join") button.disabled = !hasHost || hasRoom;
			else if (action === "leave") button.disabled = !(hasHost && hasRoom);
			else if (action === "chat" || action === "send-chat") button.disabled = !(hasHost && hasRoom);
			else button.disabled = !(hasHost && hasRoom && this.#isHost);
		}
		for (const input of shadow.querySelectorAll<HTMLInputElement>("input")) input.disabled = !hasHost;
	}

	#onAction(action: string | undefined): void {
		const host = this.#host;
		if (host === null) return;
		if (action === "join") this.#pending = this.#join(host);
		else if (action === "leave") this.#pending = this.#leave(host);
		else if (action === "play") this.#pending = this.#setPlayback(host, true);
		else if (action === "pause") this.#pending = this.#setPlayback(host, false);
		else if (action === "seek") this.#pending = this.#seekToHost(host);
		else if (action === "chat") {
			if (this.#chatPanel !== null) this.#chatPanel.hidden = !this.#chatPanel.hidden;
		} else if (action === "send-chat") this.#pending = this.#sendChat(host);
	}

	async #join(host: ReelVaultHost): Promise<void> {
		const code = (this.#codeInput?.value ?? "").trim().toLowerCase();
		if (code.length === 0) {
			host.toast("error", "Enter a room code");
			return;
		}
		const inviteToken = (this.#inviteInput?.value ?? "").trim();
		try {
			const body: { roomId: string; inviteToken?: string } = inviteToken.length > 0 ? { roomId: code, inviteToken } : { roomId: code };
			const result = await host.api.call<RoomView>("/rooms", { method: "POST", body });
			this.#roomId = code;
			this.#applyRoom(result);
			host.toast("success", "Joined room");
		} catch {
			host.toast("error", "Could not join room");
		}
	}

	async #leave(host: ReelVaultHost): Promise<void> {
		if (this.#roomId === null) return;
		try {
			await host.api.call(`/rooms/${encodeURIComponent(this.#roomId)}/leave`, { method: "POST", body: {} });
			this.#room = null;
			this.#roomId = null;
			this.#setStatus("Left room");
			this.#renderControls();
		} catch {
			host.toast("error", "Could not leave room");
		}
	}

	async #postState(host: ReelVaultHost, body: { position: number; playing: boolean; rate: number }): Promise<void> {
		if (this.#roomId === null) return;
		try {
			await host.api.call(`/rooms/${encodeURIComponent(this.#roomId)}/state`, { method: "POST", body });
		} catch {
			host.toast("error", "Could not update playback state");
		}
	}

	async #setPlayback(host: ReelVaultHost, playing: boolean): Promise<void> {
		if (this.#room === null) return;
		if (playing) host.play();
		else host.pause();
		await this.#postState(host, {
			position: clampPosition(host.getPlayerState().currentTime),
			playing,
			rate: finite(this.#room.rate, 1),
		});
	}

	async #seekToHost(host: ReelVaultHost): Promise<void> {
		if (this.#room === null) return;
		const target = computeTargetPosition(
			{
				position: finite(this.#room.position, 0),
				playing: this.#room.playing === true,
				rate: finite(this.#room.rate, 1),
				updatedAt: typeof this.#room.updatedAt === "string" ? this.#room.updatedAt : "",
			},
			Date.now(),
		);
		host.seek(target);
		await this.#postState(host, { position: target, playing: this.#room.playing === true, rate: finite(this.#room.rate, 1) });
	}

	async #sendChat(host: ReelVaultHost): Promise<void> {
		if (this.#roomId === null) return;
		const text = (this.#chatInput?.value ?? "").trim();
		if (text.length === 0) return;
		try {
			const result = await host.api.call<ChatResponse>(`/rooms/${encodeURIComponent(this.#roomId)}/chat`, {
				method: "POST",
				body: { text },
			});
			if (this.#chatInput !== null) this.#chatInput.value = "";
			if (isObject(result.message)) this.#appendChat(result.message);
		} catch {
			host.toast("error", "Could not send chat message");
		}
	}
}

if (customElements.get("rv-watch-together-controls") === undefined) {
	customElements.define("rv-watch-together-controls", WatchTogetherControls);
}
