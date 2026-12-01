import { defineStore } from "pinia";
import { firebaseAuth } from "@/boot/firebase";
import {
  chatsRepository,
  bindRepositoryStream,
  unbindRepositoryStream
} from "@/repositories";
import { Notify } from "quasar";
import { showErrorMessage } from "@/utils/util-show-error-message";
import { i18n } from "@/boot/i18n";

export const useChatsStore = defineStore("chats", {
  state: () => ({
    currentChat: null,
    unreadChats: null
  }),

  getters: {
    sortedUnreadChats: (state) => {
      if (state.unreadChats) {
        const tempChats = [...state.unreadChats];
        return tempChats.sort((a, b) => b.updateTime - a.updateTime);
      }
      return null;
    }
  },

  actions: {
    async fsAddChat(payload) {
      const chat = {
        orgId: payload.orgId,
        orgNameCached: payload.orgName,
        orgNameSlugCached: payload.orgNameSlug,
        members: payload.members,
        membersOnly: Boolean(payload.membersOnly),
        subjectDocType: payload.subjectDocType,
        subjectDocLineage: payload.subjectDocLineage,
        subjectDocTitle: payload.subjectDocTitle,
        newestMessages: []
      };

      const newChat = await chatsRepository.create(chat);

      switch (payload.subjectDocType) {
        case "action": {
          const actionsMod = await import("./store-actions");
          if (actionsMod.useActionsStore) {
            actionsMod.useActionsStore(this.$pinia).updateAction({
              id: payload.subjectDocLineage.actionId,
              updates: { chatId: newChat.id }
            });
          }
          break;
        }
        case "node": {
          const modelMod = await import("./store-model");
          if (modelMod.useModelStore) {
            modelMod.useModelStore(this.$pinia).updateNode({
              modelId: payload.subjectDocLineage.modelId,
              updates: {
                id: payload.subjectDocLineage.nodeId,
                chatId: newChat.id
              },
              successNotice: "Chat added to node"
            });
          }
          break;
        }
      }

      return newChat.id;
    },

    fsAddChatMember(payload) {
      return chatsRepository
        .addMember(payload.chatId, payload.memberId)
        .then(function () {
          Notify.create(i18n.global.t("toastChatMemberAdded"));
        })
        .catch(function (error) {
          showErrorMessage("Error adding chat member", error.message);
        });
    },

    fsRemoveChatMember(payload) {
      return chatsRepository
        .removeMember(payload.chatId, payload.memberId)
        .then(function () {
          Notify.create(i18n.global.t("toastChatMemberRemoved"));
        })
        .catch(function (error) {
          showErrorMessage("Error removing chat member", error.message);
        });
    },

    fsAddMessage(payload) {
      let unreadCounts = {};
      let unreadBy = {};
      if (this.currentChat) {
        unreadCounts = this.currentChat.unreadCounts
          ? Object.assign({}, this.currentChat.unreadCounts)
          : {};
        unreadBy = this.currentChat.unreadBy
          ? Object.assign({}, this.currentChat.unreadBy)
          : {};
        this.currentChat.members.forEach((memberId) => {
          if (memberId != firebaseAuth.currentUser.uid) {
            unreadBy[memberId] = true;
            if (Object.prototype.hasOwnProperty.call(unreadCounts, memberId)) {
              unreadCounts[memberId]++;
            } else {
              unreadCounts[memberId] = 1;
            }
          }
        });
      }
      return chatsRepository.addMessage(payload.chatId, {
        senderId: firebaseAuth.currentUser.uid,
        message: payload.message,
        unreadCounts,
        unreadBy
      });
    },

    fsResetReadCount(payload) {
      return chatsRepository.resetReadCount(payload.chatId, payload.userId);
    },

    bindUnreadChats(userId) {
      return bindRepositoryStream(this, "unreadChats", (onData, onError) =>
        chatsRepository.subscribeUnread(userId, onData, { onError })
      );
    },

    unbindUnreadChats() {
      unbindRepositoryStream(this, "unreadChats", true);
    },

    bindCurrentChat(chatId) {
      return bindRepositoryStream(this, "currentChat", (onData, onError) =>
        chatsRepository.subscribe(chatId, onData, { onError })
      );
    },

    unbindCurrentChat() {
      unbindRepositoryStream(this, "currentChat", true);
    }
  }
});

export default useChatsStore;
