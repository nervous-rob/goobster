import { lazy, StrictMode, Suspense, useCallback, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
    Navigate,
    Outlet,
    RouterProvider,
    createRootRoute,
    createRoute,
    createRouter,
    useParams,
    useRouterState,
} from '@tanstack/react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient, keys } from './lib/query';
import { bindBrowserAccount, sessionKey, SESSION_CHANGED } from './lib/browserAccount';
import type { Me } from './lib/types';
import { SessionProvider, useSession } from './hooks/useSession';
import { ToastProvider } from './hooks/useToast';
import { ConfirmProvider } from './hooks/useConfirm';
import { TutorialProvider } from './tutorials/TutorialProvider';
import { AppShell } from './shell/AppShell';
import { Login } from './shell/Login';
import { InvitePage } from './shell/InvitePage';
import { RecoverPage } from './shell/RecoverPage';
import { RegisterPage } from './shell/RegisterPage';
import { ForgotPage } from './shell/ForgotPage';
import { VerifyEmailPage } from './shell/VerifyEmailPage';
import { SharePage } from './rooms/SharePage';
import { HomeRoom } from './rooms/HomeRoom';
import { StudyRoom } from './rooms/StudyRoom';
import { TasksRoom } from './rooms/TasksRoom';
import { NoticedRoom } from './rooms/NoticedRoom';
import { InboxRoom } from './rooms/InboxRoom';
import { UsageRoom } from './rooms/UsageRoom';
import { AssistantRoom } from './rooms/AssistantRoom';
import { DecksRoom } from './rooms/DecksRoom';
import { ParlorRoom } from './rooms/ParlorRoom';
import { ActivityRoom } from './rooms/ActivityRoom';
import { FriendsView, MessagesView, PeopleRoom } from './rooms/PeopleRoom';
import { ToolsRoom } from './rooms/ToolsRoom';
import { canonicalPath } from './lib/rooms';
import { captureInstallPrompt, installChunkRecovery, registerServiceWorker } from './lib/pwa';
import { ChunkErrorBoundary } from './components/ChunkErrorBoundary';
import { featureRoute, installFeatureChunkGuard, lazyFeature } from './shell/FeatureChunk';

// These rooms ship in every installation. Leave the setup journeys, settings
// panels and documentation out of the bundle needed to sign in or chat.
function coreRoute(name: string, load: () => Promise<{ default: ComponentType }>) {
    const Room = lazy(load);
    return function CoreRoute() {
        return <Suspense fallback={<main className="pane next-pane is-in"><div className="empty" role="status">Opening {name}…</div></main>}>
            <Room />
        </Suspense>;
    };
}

const HostRoom = coreRoute('Host', () => import('./rooms/HostRoom').then((m) => ({ default: m.HostRoom })));
const SettingsRoom = coreRoute('Settings', () => import('./rooms/settings/SettingsRoom').then((m) => ({ default: m.SettingsRoom })));
const DocumentationGate = coreRoute('documentation', () => import('./docs/Documentation').then((m) => ({ default: m.Documentation })));

// Feature rooms load on demand from their own chunks (lib/rooms.cjs `chunk`),
// so a payload without the feature can leave them out (documentation/packaging.md).
const KnowledgeRoom = featureRoute('knowledge', () => import('./rooms/knowledge/KnowledgeRoom').then((m) => ({ default: m.KnowledgeRoom })));
const NotesView = featureRoute('knowledge', () => import('./rooms/knowledge/NotesView').then((m) => ({ default: m.NotesView })));
const MapView = featureRoute('knowledge', () => import('./rooms/knowledge/MapView').then((m) => ({ default: m.MapView })));
const ResearchView = featureRoute('expeditions', () => import('./rooms/knowledge/ResearchView').then((m) => ({ default: m.ResearchView })));
const ProjectListView = featureRoute('projects', () => import('./rooms/projects/ProjectListView').then((m) => ({ default: m.ProjectListView })));
const ProjectResolver = featureRoute('projects', () => import('./rooms/projects/ProjectResolver').then((m) => ({ default: m.ProjectResolver })));
const ProjectShell = featureRoute('projects', () => import('./rooms/projects/ProjectShell').then((m) => ({ default: m.ProjectShell })));
const ExchangeRoom = featureRoute('exchange', () => import('./rooms/ExchangeRoom').then((m) => ({ default: m.ExchangeRoom })));

const ConservatoryLayout = lazyFeature('music', () => import('./music-lab/ConservatoryLayout').then((m) => ({ default: m.ConservatoryLayout })));
const ConservatoryHome = lazyFeature('music', () => import('./music-lab/ConservatoryHome').then((m) => ({ default: m.ConservatoryHome })));
const IntervalExplorer = lazyFeature('music', () => import('./music-lab/components/intervals/IntervalExplorer').then((m) => ({ default: m.IntervalExplorer })));
const ChordWorkbench = lazyFeature('music', () => import('./music-lab/components/chords/ChordWorkbench').then((m) => ({ default: m.ChordWorkbench })));
const RhythmEngineLoader = lazyFeature('music', () => import('./music-lab/components/rhythm/RhythmEngineLoader').then((m) => ({ default: m.RhythmEngineLoader })));
const HarmonyEngineLoader = lazyFeature('music', () => import('./music-lab/components/harmony/HarmonyEngineLoader').then((m) => ({ default: m.HarmonyEngineLoader })));
const SpaceEngineLoader = lazyFeature('music', () => import('./music-lab/components/space/SpaceEngineLoader').then((m) => ({ default: m.SpaceEngineLoader })));
const MelodyEngineLoader = lazyFeature('music', () => import('./music-lab/components/melody/MelodyEngineLoader').then((m) => ({ default: m.MelodyEngineLoader })));
const StageEngineLoader = lazyFeature('music', () => import('./music-lab/components/stage/StageEngineLoader').then((m) => ({ default: m.StageEngineLoader })));
const StudioEngineLoader = lazyFeature('music', () => import('./music-lab/components/studio/StudioEngineLoader').then((m) => ({ default: m.StudioEngineLoader })));

function ConservatoryGate() {
    return (
        <Suspense fallback={<main className="pane next-pane is-in"><div className="empty">Opening the Conservatory…</div></main>}>
            <ConservatoryLayout />
        </Suspense>
    );
}

function Providers({ children }: { children: ReactNode }) {
    const [boundary, setBoundary] = useState(() => ({ key: '', client: createQueryClient() }));
    const onAccount = useCallback((me: Me | null) => {
        bindBrowserAccount(me);
        void boundary.client.cancelQueries();
        boundary.client.clear();
        const client = createQueryClient();
        if (me) client.setQueryData(keys.me, me);
        setBoundary({ key: sessionKey(me), client });
    }, [boundary.client]);
    useEffect(() => {
        const changed = () => onAccount(null);
        window.addEventListener(SESSION_CHANGED, changed);
        return () => window.removeEventListener(SESSION_CHANGED, changed);
    }, [onAccount]);
    return (
        <QueryClientProvider client={boundary.client} key={boundary.key}>
            <SessionProvider boundKey={boundary.key} onAccount={onAccount}>
                <ToastProvider>
                    <ConfirmProvider>
                        <TutorialProvider>{children}</TutorialProvider>
                    </ConfirmProvider>
                </ToastProvider>
            </SessionProvider>
        </QueryClientProvider>
    );
}

function Gate() {
    const me = useSession();
    if (!me) return <Login />;
    return <Outlet />;
}

const rootRoute = createRootRoute({
    component: () => (
        <Providers>
            <Outlet />
        </Providers>
    ),
});

// Public share pages render inside the full app shell (sidebar + room nav)
// but outside the login gate: the unguessable token is the only capability
// needed to READ the share, and the shell tolerates a null session (room
// links land anonymous viewers on the login screen).
const shareShellRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: 'share-shell',
    component: AppShell,
});

const shareRoute = createRoute({
    getParentRoute: () => shareShellRoute,
    path: '/share/$token',
    component: SharePage,
});

// Public, curated repository docs; no account or runtime self_docs read.
const docsIndexRoute = createRoute({
    getParentRoute: () => shareShellRoute,
    path: '/docs',
    component: () => <Navigate to="/docs/$slug" params={{ slug: 'getting-started' }} hash={true} replace />,
});

const docsPageRoute = createRoute({
    getParentRoute: () => shareShellRoute,
    path: '/docs/$slug',
    component: DocumentationGate,
});

// Invitation and password-reset landing pages are public by design: the
// token in the query string is the only capability they need.
const inviteRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/invite',
    component: InvitePage,
});

const recoverRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/recover',
    component: RecoverPage,
});

// Email-backed entry points: open sign-up, "forgot password", and the
// verification landing page. The server hides them when mail is off.
const registerRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/register',
    component: RegisterPage,
});

const forgotRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/forgot',
    component: ForgotPage,
});

const verifyEmailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/verify-email',
    component: VerifyEmailPage,
});

// Everything else lives behind the login gate.
const authedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: 'authed',
    component: Gate,
});

const appRoute = createRoute({
    getParentRoute: () => authedRoute,
    id: 'app',
    component: AppShell,
});

const indexRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/',
    component: HomeRoom,
});

// --- Canonical destinations (documentation/portal_navigation.md) ----------
// Eight primary rooms plus the account area. Route ids stay explicit so
// params keep their validation; names and aliases come from lib/rooms.

const chatRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/chat',
    component: StudyRoom,
});

const chatIdRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/chat/$conversationId',
    component: StudyRoom,
});

// Knowledge opens on Notes; Map and Research are registered views of the
// same room (lib/rooms.cjs). The bare path redirects with search and hash
// intact so a bookmarked `/knowledge?…` keeps its state.
const knowledgeRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/knowledge',
    component: KnowledgeRoom,
});

const knowledgeIndexRoute = createRoute({
    getParentRoute: () => knowledgeRoute,
    path: '/',
    component: () => <Navigate to="/knowledge/notes" search={true} hash={true} replace />,
});

const knowledgeNotesRoute = createRoute({
    getParentRoute: () => knowledgeRoute,
    path: '/notes',
    component: NotesView,
});

const knowledgeMapRoute = createRoute({
    getParentRoute: () => knowledgeRoute,
    path: '/map',
    component: MapView,
});

const knowledgeResearchRoute = createRoute({
    getParentRoute: () => knowledgeRoute,
    path: '/research',
    component: ResearchView,
});

// Projects: the list, a slug-only resolver, and one project addressed by
// its owner and slug on a registered view (lib/rooms.cjs `detail`). Two
// owners may share a slug, so the owner is part of the address; the bare
// detail path redirects to Overview with search and hash intact.
const projectsRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/projects',
    component: ProjectListView,
});

const projectResolverRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/projects/$slug',
    component: ProjectResolver,
});

function ProjectDefaultView() {
    const { owner, slug } = useParams({ strict: false }) as { owner: string; slug: string };
    return <Navigate to={`/projects/${owner}/${slug}/overview` as never} search={true} hash={true} replace />;
}

const projectDetailRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/projects/$owner/$slug',
    component: ProjectDefaultView,
});

const projectViewRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/projects/$owner/$slug/$view',
    component: ProjectShell,
});

const discussionsRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/discussions',
    component: ParlorRoom,
});

const discussionsIdRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/discussions/$conversationId',
    component: ParlorRoom,
});

// People: friends and direct messages, two views under one destination
// (documentation/friends_and_messages.md).
const peopleRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/people',
    component: PeopleRoom,
});

const peopleIndexRoute = createRoute({
    getParentRoute: () => peopleRoute,
    path: '/',
    component: () => <Navigate to="/people/friends" replace />,
});

const peopleFriendsRoute = createRoute({
    getParentRoute: () => peopleRoute,
    path: '/friends',
    component: FriendsView,
});

const peopleMessagesRoute = createRoute({
    getParentRoute: () => peopleRoute,
    path: '/messages',
    component: MessagesView,
});

const peopleThreadRoute = createRoute({
    getParentRoute: () => peopleRoute,
    path: '/messages/$threadId',
    component: MessagesView,
});

// Activity keeps delivery (Inbox), proactive attention, and scheduling as
// three views with their own actions and state - one destination, not one
// merged list.
const activityRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/activity',
    component: ActivityRoom,
});

const activityIndexRoute = createRoute({
    getParentRoute: () => activityRoute,
    path: '/',
    component: () => <Navigate to="/activity/inbox" replace />,
});

const activityInboxRoute = createRoute({
    getParentRoute: () => activityRoute,
    path: '/inbox',
    component: InboxRoom,
});

const activityAttentionRoute = createRoute({
    getParentRoute: () => activityRoute,
    path: '/attention',
    component: NoticedRoom,
});

const activityScheduledRoute = createRoute({
    getParentRoute: () => activityRoute,
    path: '/scheduled',
    component: TasksRoom,
});

const toolsRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/tools',
    component: ToolsRoom,
});

const hostRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/host',
    component: HostRoom,
});

const hostPageRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/host/$page',
    component: HostRoom,
});

const usageRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/usage',
    component: UsageRoom,
});

// Responsibilities: what the person has delegated (delegated_responsibilities.md).
const assistantRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/assistant',
    component: AssistantRoom,
});

const decksRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/decks',
    component: DecksRoom,
});

const exchangeRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/exchange',
    component: ExchangeRoom,
});

const conservatoryRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/conservatory',
    component: ConservatoryGate,
});

const conservatoryIndexRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/',
    component: ConservatoryHome,
});

const conservatoryIntervalsRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/intervals',
    component: IntervalExplorer,
});

const conservatoryChordsRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/chords',
    component: ChordWorkbench,
});

const conservatoryRhythmRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/rhythm',
    component: RhythmEngineLoader,
});

const conservatoryHarmonyRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/harmony',
    component: HarmonyEngineLoader,
});

const conservatorySpaceRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/space',
    component: SpaceEngineLoader,
});

const conservatoryMelodyRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/melody',
    component: MelodyEngineLoader,
});

const conservatoryStageRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/stage',
    component: StageEngineLoader,
});

const conservatoryStudioRoute = createRoute({
    getParentRoute: () => conservatoryRoute,
    path: '/studio',
    component: StudioEngineLoader,
});

const settingsRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/settings',
    component: SettingsRoom,
});

const settingsSectionRoute = createRoute({
    getParentRoute: () => appRoute,
    path: '/settings/$section',
    component: SettingsRoom,
});

// --- Legacy aliases --------------------------------------------------------
// Bookmarks, stored Inbox links, notification deep links, and settings
// return locations written before the rename keep their meaning: the path
// is rewritten through the registry and the resource id, query string and
// hash travel with it. Each alias is its own typed route so a conversation
// id is still validated as a param rather than swallowed by a splat.
function LegacyRedirect() {
    const pathname = useRouterState({ select: (s) => s.location.pathname });
    return <Navigate to={canonicalPath(pathname) as never} search={true} hash={true} replace />;
}

const legacyAlias = (path: string) => createRoute({
    getParentRoute: () => appRoute,
    path,
    component: LegacyRedirect,
});

const legacyRoutes = [
    '/study', '/study/$conversationId',
    '/spitball', '/spitball/$view', '/library', '/library/$view',
    '/observatory', '/observatory/graph', '/observatory/search', '/observatory/people', '/observatory/events',
    '/workshop',
    '/parlor', '/parlor/$conversationId',
    '/inbox', '/noticed', '/attention', '/tasks'
].map(legacyAlias);

const routeTree = rootRoute.addChildren([
    shareShellRoute.addChildren([shareRoute, docsIndexRoute, docsPageRoute]),
    inviteRoute,
    recoverRoute,
    registerRoute,
    forgotRoute,
    verifyEmailRoute,
    authedRoute.addChildren([appRoute.addChildren([
        indexRoute,
        chatRoute,
        chatIdRoute,
        knowledgeRoute.addChildren([
            knowledgeIndexRoute,
            knowledgeNotesRoute,
            knowledgeMapRoute,
            knowledgeResearchRoute,
        ]),
        projectsRoute,
        projectResolverRoute,
        projectDetailRoute,
        projectViewRoute,
        discussionsRoute,
        discussionsIdRoute,
        peopleRoute.addChildren([
            peopleIndexRoute,
            peopleFriendsRoute,
            peopleMessagesRoute,
            peopleThreadRoute,
        ]),
        activityRoute.addChildren([
            activityIndexRoute,
            activityInboxRoute,
            activityAttentionRoute,
            activityScheduledRoute,
        ]),
        toolsRoute,
        conservatoryRoute.addChildren([
            conservatoryIndexRoute,
            conservatoryIntervalsRoute,
            conservatoryChordsRoute,
            conservatoryRhythmRoute,
            conservatoryHarmonyRoute,
            conservatorySpaceRoute,
            conservatoryMelodyRoute,
            conservatoryStageRoute,
            conservatoryStudioRoute,
        ]),
        exchangeRoute,
        decksRoute,
        usageRoute,
        assistantRoute,
        hostRoute,
        hostPageRoute,
        settingsRoute,
        settingsSectionRoute,
        ...legacyRoutes,
    ])]),
]);

const router = createRouter({
    routeTree,
    basepath: '/app',
    defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
    interface Register {
        router: typeof router;
    }
}

// The installed-app plumbing (documentation/pwa.md): keep the install
// prompt for Settings, recover from a chunk that vanished with a deploy,
// and register the worker that makes the portal installable.
captureInstallPrompt();
installFeatureChunkGuard();
installChunkRecovery();
registerServiceWorker();

const el = document.getElementById('root');
if (!el) throw new Error('#root missing');
createRoot(el).render(
    <StrictMode>
        <ChunkErrorBoundary>
            <RouterProvider router={router} />
        </ChunkErrorBoundary>
    </StrictMode>
);
