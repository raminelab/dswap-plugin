import { findByPropsLazy } from "@webpack";

type AudioContextConstructor = new () => AudioContext;

interface DiscordSoundUtils {
    playSound?: (soundName: string) => void;
}

const discordSoundUtils = findByPropsLazy("playSound") as DiscordSoundUtils;

export function playIncomingNotificationSound(): void {
    try {
        if (typeof discordSoundUtils.playSound === "function") {
            discordSoundUtils.playSound("message1");
            return;
        }
    } catch (error) {
        console.warn("[DiscordSwap] Discord notification sound is unavailable; using fallback.", error);
    }

    try {
        const AudioContextClass =
            globalThis.AudioContext ??
            (globalThis as typeof globalThis & { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
        if (!AudioContextClass) return;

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
        window.setTimeout(() => void context.close(), 500);
    } catch (error) {
        console.warn("[DiscordSwap] Failed to play incoming notification sound.", error);
    }
}
