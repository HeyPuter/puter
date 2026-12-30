/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { AlarmController } from './alarm/AlarmController.js';
import { AppController } from './apps/AppController.js';
import { AppFeedbackController } from './feedback/AppFeedbackController.js';
import { AuthController } from './auth/AuthController.js';
import { BroadcastController } from './broadcast/BroadcastController.js';
import { DriverController } from './drivers/DriverController.js';
import { EventsController } from './events/EventsController.js';
import { FSController } from './fs/FSController.js';
import { HomepageController } from './homepage/HomepageController.js';
import { HostingController } from './hosting/HostingController.js';
import { KvShareController } from './kvShare/KvShareController.js';
import { LegacyFSController } from './fs/LegacyFSController.js';
import { MetadataController } from './fs/MetadataController.js';
import { VersionsController } from './fs/VersionsController.js';
import { NotificationController } from './notification/NotificationController.js';
import { OIDCController } from './oidc/OIDCController.js';
import { PuterAIController } from './puterai/PuterAIController.js';
import { PublicLinkController } from './share/PublicLinkController.js';
import { PublicLinkPageController } from './share/PublicLinkPageController.js';
import { ShareController } from './share/ShareController.js';
import { UploadLinkController } from './share/UploadLinkController.js';
import { StaticAssetsController } from './static/StaticAssetsController.js';
import { StaticPagesController } from './static/StaticPagesController.js';
import { SystemController } from './system/SystemController.js';
import { WebDAVController } from './webdav/WebDAVController.js';
import { WispController } from './wisp/WispController.js';
import type { IPuterControllerRegistry } from './types.js';
import { PeerController } from './peer/PeerController.js';
import { ProfileController } from './profile/ProfileController.js';

export const puterControllers = {
    staticAssets: StaticAssetsController,
    staticPages: StaticPagesController,
    auth: AuthController,
    profile: ProfileController,
    apps: AppController,
    appFeedback: AppFeedbackController,
    hosting: HostingController,
    system: SystemController,
    fs: FSController,
    fsVersions: VersionsController,
    legacyFs: LegacyFSController,
    fileMetadata: MetadataController,
    puterAi: PuterAIController,
    drivers: DriverController,
    broadcast: BroadcastController,
    notification: NotificationController,
    events: EventsController,
    kvShare: KvShareController,
    share: ShareController,
    publicLink: PublicLinkController,
    uploadLink: UploadLinkController,
    publicLinkPage: PublicLinkPageController,
    webdav: WebDAVController,
    oidc: OIDCController,
    wisp: WispController,
    peer: PeerController,
    alarm: AlarmController,
    // Last so its catch-all static fallback doesn't shadow earlier routes.
    homepage: HomepageController,
} satisfies IPuterControllerRegistry;
