package cn.nextmusic.app.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class SessionStateStoreTest {

    private static SessionStateStore.Data sample() {
        SessionStateStore.Data d = new SessionStateStore.Data();
        d.songId = 42;
        d.title = "歌";
        d.artist = "歌手";
        d.album = "专辑";
        d.artworkUrl = "https://example.com/a.jpg";
        d.durationMs = 200000;
        d.positionMs = 1000;
        d.playing = true;
        d.loading = false;
        d.canPrev = true;
        d.canNext = true;
        return d;
    }

    @Test
    public void copyIsDeepCopy() {
        SessionStateStore.Data d = new SessionStateStore.Data();
        d.songId = 42;
        d.title = "歌";
        d.playing = true;
        d.positionMs = 1000;

        SessionStateStore.Data c = SessionStateStore.copy(d);

        assertNotSame(d, c);
        assertEquals(42, c.songId);
        assertEquals("歌", c.title);
        assertTrue(c.playing);

        c.positionMs = 2000;
        c.title = "改";
        c.playing = false;
        assertEquals(1000, d.positionMs);
        assertEquals("歌", d.title);
        assertTrue(d.playing);
    }

    @Test
    public void notificationSignatureIgnoresPositionAndDuration() {
        SessionStateStore.Data d1 = sample();
        SessionStateStore.Data d2 = sample();
        d2.positionMs = 99999;
        d2.durationMs = 1;

        assertEquals(
                SessionStateStore.notificationSignature(d1),
                SessionStateStore.notificationSignature(d2));
    }

    @Test
    public void notificationSignatureChangesWithPlayingOrSongId() {
        SessionStateStore.Data base = sample();

        SessionStateStore.Data paused = sample();
        paused.playing = false;
        assertNotEquals(
                SessionStateStore.notificationSignature(base),
                SessionStateStore.notificationSignature(paused));

        SessionStateStore.Data otherSong = sample();
        otherSong.songId = 43;
        assertNotEquals(
                SessionStateStore.notificationSignature(base),
                SessionStateStore.notificationSignature(otherSong));
    }

    @Test
    public void notificationSignatureChangesWithMetadataFields() {
        SessionStateStore.Data base = sample();

        SessionStateStore.Data otherTitle = sample();
        otherTitle.title = "另一首";
        assertNotEquals(
                SessionStateStore.notificationSignature(base),
                SessionStateStore.notificationSignature(otherTitle));

        SessionStateStore.Data otherArtwork = sample();
        otherArtwork.artworkUrl = "https://example.com/b.jpg";
        assertNotEquals(
                SessionStateStore.notificationSignature(base),
                SessionStateStore.notificationSignature(otherArtwork));

        SessionStateStore.Data noNext = sample();
        noNext.canNext = false;
        assertNotEquals(
                SessionStateStore.notificationSignature(base),
                SessionStateStore.notificationSignature(noNext));
    }

    @Test
    public void commandForNotificationActionMapsKnownActions() {
        assertEquals("prev", PlaybackCommands.commandForNotificationAction(PlaybackCommands.ACTION_PREV));
        assertEquals("play", PlaybackCommands.commandForNotificationAction(PlaybackCommands.ACTION_PLAY));
        assertEquals("pause", PlaybackCommands.commandForNotificationAction(PlaybackCommands.ACTION_PAUSE));
        assertEquals("next", PlaybackCommands.commandForNotificationAction(PlaybackCommands.ACTION_NEXT));
    }

    @Test
    public void commandForNotificationActionReturnsNullForOthers() {
        assertNull(PlaybackCommands.commandForNotificationAction(null));
        assertNull(PlaybackCommands.commandForNotificationAction("unknown"));
        assertNull(PlaybackCommands.commandForNotificationAction(PlaybackCommands.ACTION_SYNC));
        assertNull(PlaybackCommands.commandForNotificationAction(PlaybackCommands.ACTION_STOP));
    }

    @Test
    public void actionConstantsAreDistinctAndPrefixed() {
        String[] all = {
            PlaybackCommands.ACTION_SYNC,
            PlaybackCommands.ACTION_PREV,
            PlaybackCommands.ACTION_PLAY,
            PlaybackCommands.ACTION_PAUSE,
            PlaybackCommands.ACTION_NEXT,
            PlaybackCommands.ACTION_STOP,
        };
        Set<String> unique = new HashSet<>(Arrays.asList(all));
        assertEquals(all.length, unique.size());
        for (String action : all) {
            assertNotNull(action);
            assertTrue(action, action.startsWith("cn.nextmusic.app.media.action."));
        }
    }

    @Test
    public void setSnapshotClearHoldsDefensiveCopies() {
        SessionStateStore.clear();
        assertEquals(0, SessionStateStore.snapshot().songId);

        SessionStateStore.Data d = sample();
        SessionStateStore.set(d);

        d.songId = 999;
        SessionStateStore.Data snapshot = SessionStateStore.snapshot();
        assertEquals(42, snapshot.songId);
        assertEquals("歌", snapshot.title);
        assertEquals("歌手", snapshot.artist);
        assertEquals("专辑", snapshot.album);
        assertEquals("https://example.com/a.jpg", snapshot.artworkUrl);
        assertEquals(200000, snapshot.durationMs);
        assertEquals(1000, snapshot.positionMs);
        assertTrue(snapshot.playing);
        assertTrue(snapshot.canPrev);
        assertTrue(snapshot.canNext);

        snapshot.songId = 7;
        assertEquals(42, SessionStateStore.snapshot().songId);

        SessionStateStore.clear();
        SessionStateStore.Data cleared = SessionStateStore.snapshot();
        assertEquals(0, cleared.songId);
        assertEquals("", cleared.title);
        assertFalse(cleared.playing);
    }

    @Test
    public void concurrentSetAndSnapshotAreSafe() throws Exception {
        final int threads = 8;
        final int iterations = 500;
        SessionStateStore.clear();
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        AtomicReference<Throwable> error = new AtomicReference<>();

        for (int t = 0; t < threads; t++) {
            final int id = t;
            pool.execute(() -> {
                try {
                    start.await();
                    for (int i = 0; i < iterations; i++) {
                        SessionStateStore.Data d = sample();
                        d.songId = id + 1;
                        d.title = "歌" + i;
                        SessionStateStore.set(d);

                        SessionStateStore.Data snapshot = SessionStateStore.snapshot();
                        assertTrue(snapshot.songId >= 1 && snapshot.songId <= threads);
                        assertNotNull(snapshot.title);
                        snapshot.songId = -1;
                    }
                } catch (Throwable e) {
                    error.compareAndSet(null, e);
                }
            });
        }

        start.countDown();
        pool.shutdown();
        assertTrue(pool.awaitTermination(30, TimeUnit.SECONDS));
        if (error.get() != null) {
            throw new AssertionError(error.get());
        }

        SessionStateStore.clear();
        assertEquals(0, SessionStateStore.snapshot().songId);
    }
}
