import { EmbedPanel } from '@/components/embed-panel'
import { ExtractPanel } from '@/components/extract-panel'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

export function App() {
  return (
    <Tabs defaultValue="embed" className="relative block lg:h-dvh">
      <h1 className="px-4 pt-3.5 text-[0.9375rem] font-medium text-primary-deep lg:absolute lg:top-5 lg:left-7 lg:p-0">
        PhotoSteganography
      </h1>
      <TabsList
        variant="line"
        aria-label="操作"
        className="flex w-auto justify-start gap-7 px-4 group-data-[orientation=horizontal]/tabs:h-12 lg:absolute lg:top-5 lg:right-6 lg:z-10 lg:w-(--form-width) lg:px-6 lg:group-data-[orientation=horizontal]/tabs:h-14"
      >
        <TabsTrigger value="embed">埋め込む</TabsTrigger>
        <TabsTrigger value="extract">取り出す</TabsTrigger>
      </TabsList>
      {/* 切り替えても入力と結果が残るよう、両方を置いたまま片方を隠す */}
      <TabsContent value="embed" forceMount className="data-[state=inactive]:hidden lg:h-full">
        <EmbedPanel />
      </TabsContent>
      <TabsContent value="extract" forceMount className="data-[state=inactive]:hidden lg:h-full">
        <ExtractPanel />
      </TabsContent>
    </Tabs>
  )
}
