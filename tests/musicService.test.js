const { AudioPlayerStatus } = require('@discordjs/voice');
const MusicService = require('@goobster/core/services/voice/musicService');

jest.mock('@goobster/core/services/spotdl/spotdlService', () => class FakeSpotDL {});

test('background tracks share listeners and release old resources and connections', async () => {
    jest.spyOn(require('child_process'), 'execSync').mockReturnValue(Buffer.alloc(0));
    jest.spyOn(MusicService.prototype, 'ensureMusicCacheDir').mockResolvedValue();
    jest.spyOn(require('axios'), 'get').mockResolvedValue({ data: Buffer.alloc(16) });
    let service;
    try {
        service = new MusicService({});
        const { player } = service;
        const listeners = () => player.eventNames().map(name => [name, player.listenerCount(name)]);
        const baseline = listeners();
        let state = { status: AudioPlayerStatus.Idle };
        const transition = next => {
            player.emit('stateChange', state, next);
            state = next;
        };
        jest.spyOn(player, 'play').mockImplementation(resource => {
            transition({ status: AudioPlayerStatus.Playing, resource });
        });
        service.createAudioResource = async () => {
            const resource = {};
            service.activeResources.add(resource);
            return resource;
        };

        expect(service.memoryMonitorInterval).toBeNull();
        const connections = Array.from({ length: 12 }, () => ({
            state: { status: 'ready' }, subscribe: jest.fn().mockReturnValue({})
        }));
        for (const connection of connections) {
            expect(await service.playBackgroundMusic('https://example.test/music', connection)).toBe(player);
            expect(service.activeResources.size).toBe(1);
        }
        expect(listeners()).toEqual(baseline);
        expect(service.memoryMonitorInterval).toBeTruthy();
        transition({ ...state, status: AudioPlayerStatus.AutoPaused });
        for (const old of connections.slice(0, -1)) expect(old.subscribe).toHaveBeenCalledTimes(1);
        expect(connections.at(-1).subscribe).toHaveBeenCalledTimes(2);
        expect(service.memoryMonitorInterval).toBeNull();
        transition({ ...state, status: AudioPlayerStatus.Playing });
        expect(service.memoryMonitorInterval).toBeTruthy();
        transition({ status: AudioPlayerStatus.Idle });
        expect(service.backgroundConnection).toBeNull();
        expect(service.activeResources.size).toBe(0);
        expect(service.memoryMonitorInterval).toBeNull();
    } finally {
        service?.dispose();
        jest.restoreAllMocks();
    }
});
