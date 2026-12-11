import { lookupModule } from "@valenced/modules/finders";
import { withProps } from "@valenced/modules/finders/filters";

type AudioContextConstructor = new () => {
    currentTime: number;
    destination: unknown;
    createGain(): {
        gain: {
            setValueAtTime(value: number, startTime: number): void;
            exponentialRampToValueAtTime(value: number, endTime: number): void;
        };
        connect(destination: unknown): void;
    };
    createOscillator(): {
        type: "sine" | "square" | "sawtooth" | "triangle";
        frequency: { value: number };
        connect(destination: unknown): void;
        start(when?: number): void;
        stop(when?: number): void;
    };
    resume(): Promise<void>;
    close(): Promise<void>;
};

interface DiscordSoundUtils {
    playSound?: (soundName: string) => void;
}

export function playIncomingNotificationSound(): void {
    try {
        const [discordSoundUtils] = lookupModule(withProps<DiscordSoundUtils>("playSound"));
        if (typeof discordSoundUtils?.playSound === "function") {
            discordSoundUtils.playSound("message1");
            return;
        }
    } catch (error) {
        console.warn("[DiscordSwap] Discord notification sound is unavailable; using fallback.", error);
    }

    try {
        const AudioContextClass =
            (globalThis as typeof globalThis & { AudioContext?: AudioContextConstructor }).AudioContext ??
            (globalThis as typeof globalThis & { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
        if (!AudioContextClass) {
            console.warn("[DiscordSwap] Incoming notification sound is unavailable in this Valenced runtime.");
            return;
        }

        const context = new AudioContextClass();
        const now = context.currentTime;
        const gain = context.createGain();
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.18, now + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);
        gain.connect(context.destination);

        [660, 880].forEach((frequency, index) => {
            const oscillator = context.createOscillator();
            oscillator.type = "sine";
            oscillator.frequency.value = frequency;
            oscillator.connect(gain);
            oscillator.start(now + index * 0.12);
            oscillator.stop(now + 0.42);
        });

        void context.resume();
        globalThis.setTimeout(() => void context.close(), 500);
    } catch (error) {
        console.warn("[DiscordSwap] Failed to play incoming notification sound.", error);
    }
}
