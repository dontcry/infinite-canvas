"use client";

import { DeleteOutlined, EditOutlined, FolderAddOutlined } from "@ant-design/icons";
import { Search } from "lucide-react";
import { type UIEvent, useEffect, useState } from "react";
import { App, Button, Empty, Form, Input, Modal, Popconfirm, Select, Space, Spin, Tag, Tooltip } from "antd";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { PromptCard } from "@/components/prompts/prompt-card";
import { PromptDetailDialog } from "@/components/prompts/prompt-detail-dialog";
import { usePromptList } from "@/components/prompts/use-prompt-list";
import { useCopyText } from "@/hooks/use-copy-text";
import { cn } from "@/lib/utils";
import { useAssetStore } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";
import { deleteAdminPrompt, fetchAdminPromptCategories, saveAdminPrompt } from "@/services/api/admin";
import { ALL_PROMPTS_OPTION, type Prompt } from "@/services/api/prompts";

type PromptFormValues = {
    id?: string;
    title: string;
    prompt: string;
    category: string;
    tagsText?: string;
    coverUrl?: string;
};

export default function PromptsPage() {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const token = useUserStore((state) => state.token);
    const user = useUserStore((state) => state.user);
    const isAdmin = Boolean(token && user?.role === "admin");
    const [form] = Form.useForm<PromptFormValues>();

    const [titleInput, setTitleInput] = useState("");
    const [titleKeyword, setTitleKeyword] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [selectedCategory, setSelectedCategory] = useState(ALL_PROMPTS_OPTION);
    const [selectedPrompt, setSelectedPrompt] = useState<Prompt | null>(null);
    const [editingPrompt, setEditingPrompt] = useState<Prompt | null>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const addAsset = useAssetStore((state) => state.addAsset);
    const copyText = useCopyText();
    const { query, items: promptItems, tags: promptTags, categories: promptCategoryOptions, total: totalPrompts } = usePromptList({ keyword: titleKeyword, tags: selectedTags, category: selectedCategory });

    // 分类选项（仅 admin 需要，用于新增/编辑时选择分类）
    const categoriesQuery = useQuery({
        queryKey: ["admin", "prompt-categories", token],
        queryFn: () => fetchAdminPromptCategories(token),
        enabled: isAdmin,
        retry: false,
    });
    const adminCategories = categoriesQuery.data || [];
    const categorySelectOptions = (adminCategories.length ? adminCategories.map((c) => ({ label: `${c.name} (${c.category})`, value: c.category })) : promptCategoryOptions.filter((c) => c !== ALL_PROMPTS_OPTION).map((c) => ({ label: c, value: c })));

    const refreshList = () => queryClient.invalidateQueries({ queryKey: ["prompts"] });

    const saveMutation = useMutation({
        mutationFn: (values: PromptFormValues) =>
            saveAdminPrompt(token, {
                ...(values.id ? { id: values.id } : {}),
                title: values.title,
                prompt: values.prompt,
                category: values.category,
                tags: (values.tagsText || "").split(",").map((t) => t.trim()).filter(Boolean),
                coverUrl: values.coverUrl || "",
            }),
        onSuccess: async () => {
            await refreshList();
            message.success("提示词已保存");
            setEditorOpen(false);
            setEditingPrompt(null);
        },
        onError: (error) => message.error(error instanceof Error ? error.message : "保存失败"),
    });

    const deleteMutation = useMutation({
        mutationFn: (id: string) => deleteAdminPrompt(token, id),
        onSuccess: async () => {
            await refreshList();
            message.success("提示词已删除");
        },
        onError: (error) => message.error(error instanceof Error ? error.message : "删除失败"),
    });

    useEffect(() => {
        if (query.isError) {
            message.error(query.error instanceof Error ? query.error.message : "获取提示词失败");
        }
    }, [message, query.error, query.isError]);

    useEffect(() => {
        if (editorOpen) {
            form.setFieldsValue({
                id: editingPrompt?.id,
                title: editingPrompt?.title || "",
                prompt: editingPrompt?.prompt || "",
                category: editingPrompt?.category || adminCategories[0]?.category || "system",
                tagsText: editingPrompt?.tags?.join(", ") || "",
                coverUrl: editingPrompt?.coverUrl || "",
            });
        }
    }, [editorOpen, editingPrompt, adminCategories, form]);

    const openCreate = () => {
        setEditingPrompt(null);
        setEditorOpen(true);
    };

    const openEdit = (item: Prompt) => {
        setEditingPrompt(item);
        setEditorOpen(true);
    };

    const submitEditor = async () => {
        const values = await form.validateFields();
        saveMutation.mutate(values);
    };

    const toggleTag = (tag: string) => {
        if (tag === ALL_PROMPTS_OPTION) return setSelectedTags([]);
        setSelectedTags((items) => (items.includes(tag) ? items.filter((item) => item !== tag) : [...items, tag]));
    };

    const savePromptAsset = (item: Prompt) => {
        addAsset({ kind: "text", title: item.title, coverUrl: item.coverUrl, tags: item.tags, source: item.category, data: { content: item.prompt }, metadata: { source: "prompt-library", promptId: item.id, githubUrl: item.githubUrl } });
        message.success("已加入我的素材");
    };

    const searchByTitleInput = () => {
        setTitleKeyword(titleInput);
    };

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        if (query.hasNextPage && !query.isFetchingNextPage && target.scrollTop + target.clientHeight >= target.scrollHeight - 160) {
            void query.fetchNextPage();
        }
    };

    const adminActions = (item: Prompt) => (
        <Space size={2}>
            <Tooltip title="编辑">
                <Button type="text" size="small" icon={<EditOutlined />} onClick={() => openEdit(item)} />
            </Tooltip>
            <Popconfirm title="确认删除这条提示词？" okText="删除" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={() => deleteMutation.mutate(item.id)}>
                <Tooltip title="删除">
                    <Button type="text" size="small" danger icon={<DeleteOutlined />} />
                </Tooltip>
            </Popconfirm>
        </Space>
    );

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background text-stone-800 dark:text-stone-100">
            <main
                className="min-h-0 flex-1 overflow-y-auto bg-background bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] px-6 py-8 [background-size:16px_16px] dark:bg-[radial-gradient(rgba(245,245,244,.16)_1px,transparent_1px)]"
                onScroll={handleListScroll}
            >
                <div className="pb-8">
                    <div className="mx-auto max-w-5xl text-center">
                        <h1 className="text-4xl font-semibold tracking-tight text-stone-950 dark:text-stone-100">提示词中心</h1>
                        <p className="mt-3 text-sm text-stone-500 dark:text-stone-400">共 {totalPrompts} 条提示词，按标题、标签与分类快速查找灵感。</p>
                    </div>
                    {query.isLoading ? (
                        <div className="flex h-60 items-center justify-center">
                            <Spin />
                        </div>
                    ) : null}
                    {!query.isLoading ? (
                        <>
                            <div className="mx-auto mt-8 flex w-full max-w-2xl items-center gap-2">
                                <Input size="large" className="w-full" prefix={<Search className="size-4 text-stone-400" />} value={titleInput} placeholder="按标题查询，按 Enter 搜索" onChange={(event) => setTitleInput(event.target.value)} onPressEnter={searchByTitleInput} />
                                {isAdmin ? (
                                    <Button size="large" type="primary" icon={<FolderAddOutlined />} onClick={openCreate}>
                                        新增
                                    </Button>
                                ) : null}
                            </div>
                            <div className="mx-auto mt-6 grid max-w-6xl gap-3 text-left">
                                <div className="grid gap-2 sm:grid-cols-[56px_minmax(0,1fr)] sm:items-start">
                                    <div className="pt-2 text-xs font-medium text-stone-500 dark:text-stone-400">分类</div>
                                    <div className="flex flex-wrap gap-2">
                                        {promptCategoryOptions.map((category) => (
                                            <Tag.CheckableTag key={category} checked={selectedCategory === category} className={cn("prompt-filter-tag", selectedCategory === category && "is-active")} onChange={() => setSelectedCategory(category)}>
                                                {category}
                                            </Tag.CheckableTag>
                                        ))}
                                    </div>
                                </div>
                                <div className="grid gap-2 sm:grid-cols-[56px_minmax(0,1fr)] sm:items-start">
                                    <div className="pt-2 text-xs font-medium text-stone-500 dark:text-stone-400">标签</div>
                                    <div className="thin-scrollbar flex max-h-[112px] flex-wrap gap-2 overflow-y-auto pr-1">
                                        {promptTags.map((tag) => (
                                            <Tag.CheckableTag
                                                key={tag}
                                                checked={tag === ALL_PROMPTS_OPTION ? selectedTags.length === 0 : selectedTags.includes(tag)}
                                                className={cn("prompt-filter-tag", (tag === ALL_PROMPTS_OPTION ? selectedTags.length === 0 : selectedTags.includes(tag)) && "is-active")}
                                                onChange={() => toggleTag(tag)}
                                            >
                                                {tag}
                                            </Tag.CheckableTag>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        </>
                    ) : null}
                </div>

                {!query.isLoading ? (
                    <div>
                        <div className="mx-auto grid max-w-7xl gap-5 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                            {promptItems.map((item) => (
                                <PromptCard
                                    key={item.id}
                                    item={item}
                                    onOpen={() => setSelectedPrompt(item)}
                                    onCopy={() => copyText(item.prompt, "提示词已复制")}
                                    extraAction={
                                        isAdmin ? (
                                            adminActions(item)
                                        ) : (
                                            <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => savePromptAsset(item)}>
                                                加入我的素材
                                            </Button>
                                        )
                                    }
                                />
                            ))}
                        </div>
                        {promptItems.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有找到匹配的提示词" className="py-16" /> : null}
                        <div className="mx-auto mt-6 max-w-7xl text-center text-xs text-stone-500 dark:text-stone-400">
                            {query.isFetchingNextPage ? "加载中..." : query.hasNextPage ? "继续向下滚动加载更多" : promptItems.length > 0 ? "已经到底了" : null}
                        </div>
                    </div>
                ) : null}
            </main>

            <PromptDetailDialog prompt={selectedPrompt} onClose={() => setSelectedPrompt(null)} onCopy={(prompt) => copyText(prompt, "提示词已复制")} onSaveAsset={savePromptAsset} />

            <Modal
                title={editingPrompt ? "编辑提示词" : "新增提示词"}
                open={editorOpen}
                onCancel={() => setEditorOpen(false)}
                onOk={submitEditor}
                okText="保存"
                cancelText="取消"
                confirmLoading={saveMutation.isPending}
                width={720}
                destroyOnHidden
            >
                <Form form={form} layout="vertical" className="mt-4" preserve={false}>
                    {editingPrompt ? (
                        <Form.Item name="id" hidden>
                            <Input />
                        </Form.Item>
                    ) : null}
                    <Form.Item label="标题" name="title" rules={[{ required: true, message: "请输入标题" }]}>
                        <Input placeholder="提示词标题" />
                    </Form.Item>
                    <Form.Item label="提示词内容" name="prompt" rules={[{ required: true, message: "请输入提示词内容" }]}>
                        <Input.TextArea rows={8} placeholder="输入完整提示词内容" showCount />
                    </Form.Item>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <Form.Item label="分类" name="category" rules={[{ required: true, message: "请选择分类" }]}>
                            <Select options={categorySelectOptions} placeholder="选择分类" />
                        </Form.Item>
                        <Form.Item label="标签（逗号分隔）" name="tagsText">
                            <Input placeholder="例如：写实, 人像, 光影" />
                        </Form.Item>
                    </div>
                    <Form.Item label="封面 URL（可选，留空则显示统一占位图）" name="coverUrl">
                        <Input placeholder="https://..." />
                    </Form.Item>
                </Form>
            </Modal>
        </div>
    );
}
