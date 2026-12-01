package br.com.ia4tube.app.feature.assistant

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import br.com.ia4tube.app.feature.home.PremiumHomePalette
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal fun assistantFreePreviewOnly(snapshot: AssistantSnapshot?): Boolean =
    snapshot?.preview?.status == "available" &&
        (!snapshot.connected || (snapshot.images <= 0 && snapshot.videos <= 0))

internal fun assistantHasPreviewDownload(preview: AssistantPreview, saved: Boolean): Boolean =
    preview.status == "ready" && (preview.downloaded || saved)

@Composable
internal fun AssistantFreePreviewCard(
    preview: AssistantPreview,
    draft: AssistantDraft?,
    connected: Boolean,
    state: AssistantUiState,
    palette: PremiumHomePalette,
    onCreate: (AssistantDraft, String) -> Unit,
    onDownload: () -> Unit,
    onInstagram: () -> Unit,
    onAddLogo: () -> Unit,
    loadPhoto: suspend (String) -> ByteArray?,
    loadPreview: suspend () -> ByteArray?,
) {
    if (preview.status == "unavailable" && preview.message.isBlank()) return
    Column(
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(palette.cameraBackground)
            .padding(12.dp)
            .testTag("assistant_free_preview"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        when (preview.status) {
            "available" -> {
                val first = draft?.items?.firstOrNull { it.photoId.isNotBlank() && it.kind == "image" }
                if (draft == null || first == null) {
                    Text("Envie uma foto e diga o que quer divulgar. Sua primeira arte é grátis para baixar.",
                        color = palette.textPrimary, fontSize = 14.sp)
                } else {
                    PreviewPicture(first.photoId, "Foto para a arte grátis", 140) { loadPhoto(first.photoId) }
                    if (state.snapshot?.hasLogo == true) {
                        PreviewAction(
                            if (draft.items.size > 1) "Criar arte grátis com esta foto" else "Criar arte grátis",
                            !state.busy && !state.retryPending,
                            palette,
                            Modifier.testTag("assistant_free_preview_create"),
                        ) { onCreate(draft, first.photoId) }
                    } else {
                        Text("Adicione a logo da sua empresa", color = palette.textPrimary, fontSize = 14.sp,
                            modifier = Modifier.testTag("assistant_free_preview_logo_required"))
                        PreviewAction("Adicionar logo", !state.busy && !state.retryPending, palette,
                            Modifier.testTag("assistant_free_preview_add_logo"), onAddLogo)
                    }
                }
            }
            "queued", "generating" -> Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = palette.primaryBorder)
                Text("Criando sua arte grátis…", color = palette.textPrimary, fontSize = 14.sp)
            }
            "ready" -> {
                Text("Sua arte grátis está pronta!", color = palette.textPrimary, fontSize = 14.sp)
                PreviewPicture("free-preview-result", "Sua arte grátis", 320, loadPreview)
                PreviewAction(
                    if (state.previewSaving) "Salvando…" else "Baixar imagem",
                    !state.previewSaving,
                    palette,
                    Modifier.testTag("assistant_free_preview_download"),
                    onDownload,
                )
                if (state.previewSaved) {
                    Text("Arte salva na galeria", color = palette.primaryBorder, fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.testTag("assistant_free_preview_saved")
                            .semantics { liveRegion = LiveRegionMode.Polite })
                }
                if (assistantHasPreviewDownload(preview, state.previewSaved)) {
                    val bonusText = if (connected) "Seu Instagram está conectado. A promoção oferece até 5 artes grátis."
                    else "Conecte seu Instagram e ganhe mais 5 artes grátis."
                    Text(bonusText, color = palette.textPrimary, fontSize = 14.sp,
                        modifier = Modifier.testTag("assistant_free_preview_bonus"))
                    if (!connected) {
                        val buttonColor = palette.primaryBorder
                        Button(
                            onClick = onInstagram,
                            modifier = Modifier.fillMaxWidth().testTag("assistant_free_preview_instagram"),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = buttonColor,
                                contentColor = if (buttonColor.luminance() < 0.179f) Color.White else Color.Black,
                            ),
                        ) {
                            Text("Conectar Instagram", fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
            "unavailable" -> Text(preview.message, color = palette.textSecondary, fontSize = 13.sp)
        }
    }
}

@Composable
private fun PreviewPicture(key: String, description: String, maxHeightDp: Int, load: suspend () -> ByteArray?) {
    val bitmap by produceState<ImageBitmap?>(null, key) {
        value = try {
            val bytes = load()
            if (bytes == null) null else withContext(Dispatchers.Default) {
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply {
                    inSampleSize = if (maxHeightDp > 140) 2 else 1
                })?.asImageBitmap()
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            null
        }
    }
    bitmap?.let {
        Image(it, contentDescription = description, contentScale = ContentScale.Fit,
            modifier = Modifier.fillMaxWidth().heightIn(max = maxHeightDp.dp).clip(RoundedCornerShape(8.dp)))
    }
}

@Composable
private fun PreviewAction(text: String, enabled: Boolean, palette: PremiumHomePalette, modifier: Modifier, action: () -> Unit) {
    Button(
        onClick = action,
        enabled = enabled,
        modifier = modifier.fillMaxWidth(),
        colors = ButtonDefaults.buttonColors(containerColor = palette.primaryBorder, contentColor = Color(0xFF211706)),
    ) {
        Text(text)
    }
}
